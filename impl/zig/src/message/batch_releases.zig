//! Grant release needs for a prepared publication. The exchange ref is
//! unknown at preparation. Encode the largest possible ref and compact
//! its slot once, when the publication worker reaches the hook.
const std = @import("std");
const msg = @import("../message.zig");
const rp = @import("../request_pump.zig");
const machine = @import("../machine/machine.zig");
const batch = @import("../machine/batch_reload.zig");
const caps = machine.capabilities;
const Text = []const u8;
const placeholder = std.math.minInt(i64);

fn encode(s: *msg.Session, r: msg.Release, ref: i64) ![]u8 {
    if (s.callbacks) return msg.binRelease(s, ref, r);
    var out = msg.Out.init(s.gpa);
    defer out.deinit();
    try msg.jsonNeed(&out, ref, "release", r);
    return out.finish();
}

const Frame = struct {
    script: Text,
    grant: Text,
    bytes: []u8,
    binary: bool,

    fn bind(f: Frame, ref: i64) Text {
        var buf: [32]u8 = undefined;
        const digits = if (f.binary) blk: {
            var fixed = std.heap.FixedBufferAllocator.init(&buf);
            var writer = rp.Writer.init(fixed.allocator());
            writer.out = .initBuffer(&buf);
            writer.int(ref) catch unreachable;
            break :blk writer.out.items;
        } else blk: {
            var writer = std.Io.Writer.fixed(&buf);
            msg.writeInt(&writer, ref) catch unreachable;
            break :blk writer.buffered();
        };
        // Binary has the prefix, layout, callback, list tag and count.
        // The first positional field is the ref, a tag and up to ten bytes.
        const start: usize = if (f.binary) rp.prefix.len + 4 else "{\"ref\":".len;
        const width: usize = if (f.binary) 11 else 22;
        const dst = f.bytes[width - digits.len ..];
        std.mem.copyBackwards(u8, dst[0..start], f.bytes[0..start]);
        @memcpy(dst[start..][0..digits.len], digits);
        return dst;
    }
};

pub const Releases = struct {
    session: *msg.Session,
    group: *machine.Group = undefined,
    id: Text = "",
    frames: []const Frame = &.{},
    next: usize = 0,
    waiting: ?i64 = null,

    pub fn reserve(self: *Releases, stage: *batch.Stage, id: Text) !void {
        const a = stage.evidence.arena.allocator();
        var frames: std.ArrayList(Frame) = .empty;
        const s = self.session;
        for (stage.changes.items) |change| for (change.grants) |sg| {
            const hook = sg.grant.capability.release orelse continue;
            if (hook.call != msg.releaseHook or hook.context != @as(?*anyopaque, s)) continue;
            const r: msg.Release = .{ .script = @constCast(change.live.name), .grant = @constCast(sg.name), .reason = .reload, .now = stage.group.clock };
            const bytes = try encode(s, r, placeholder);
            defer s.gpa.free(bytes);
            if (bytes.len > (if (s.chunked_wasi) msg.max_message else msg.max_frame)) return error.OutOfMemory;
            try frames.append(a, .{ .script = r.script, .grant = r.grant, .bytes = try a.dupe(u8, bytes), .binary = s.callbacks });
        };
        self.group = stage.group;
        self.id = id;
        self.frames = frames.items;
    }

    pub fn pause(self: *Releases, gc: *const caps.GrantContext) void {
        const f = self.frames[self.next];
        std.debug.assert(gc.group == @as(?*anyopaque, self.group) and gc.reason == .reload);
        std.debug.assert(std.mem.eql(u8, f.script, gc.script) and std.mem.eql(u8, f.grant, gc.grant));
        self.group.pauseForRelease();
    }

    /// The returned need borrows staging until the matching acknowledgement.
    /// Null means the terminal outcome is installed and staging is gone.
    pub fn publish(self: *Releases, ref: i64) !?Text {
        if (self.waiting != null) return error.AwaitingRelease;
        const s = self.session;
        std.debug.assert(s.batch_releases == null);
        s.batch_releases = self;
        defer s.batch_releases = null;
        if (try batch.Attempts.resolve(self.group, self.id, .publish)) {
            self.frames = &.{};
            return null;
        }
        const need = self.frames[self.next].bind(ref);
        self.next += 1;
        self.waiting = ref;
        return need;
    }

    pub fn acknowledge(self: *Releases, ref: i64) !?Text {
        if (self.waiting != ref) return error.UnexpectedResult;
        self.waiting = null;
        self.group.clearReleasePause();
        return self.publish(ref);
    }
};

test "Batch Reload reactor release needs match both codecs after allocator exhaustion" {
    const t = std.testing;
    for ([_]bool{ false, true }) |binary| for ([_]i64{ 0, 129, std.math.maxInt(i64), placeholder }) |ref| {
        var failing = t.FailingAllocator.init(t.allocator, .{});
        const a = failing.allocator();
        const s = msg.Session.init(a).?;
        defer s.deinit();
        s.callbacks = binary;
        var g = machine.Group.init(a, null);
        defer g.deinit();
        var cap: caps.Capability = .{ .name = "resource", .operations = &.{}, .release = .{ .call = msg.releaseHook, .context = s } };
        var grant: caps.Grant = .{ .capability = &cap, .operations = &.{} };
        const src = "on go\nreturn 1\nend go\n";
        _ = (try g.load("s", src, .{ .grants = &.{ .{ .name = "z", .grant = &grant }, .{ .name = "a", .grant = &grant } } })).loaded;
        var review = try batch.Attempts.preflight(&g, &.{.{ .name = "s", .source = src ++ "-- new\n" }});
        defer review.evidence.deinit();
        var releases: Releases = .{ .session = s };
        try t.expect(try batch.Attempts.prepareWith(&g, "id", review.plan.?, &releases) == null);
        const first = try encode(s, .{ .script = @constCast("s"), .grant = @constCast("a"), .reason = .reload, .now = g.clock }, ref);
        defer a.free(first);
        const second = try encode(s, .{ .script = @constCast("s"), .grant = @constCast("z"), .reason = .reload, .now = g.clock }, ref);
        defer a.free(second);
        failing.fail_index = failing.alloc_index;
        failing.resize_fail_index = failing.resize_index;
        try t.expectEqualSlices(u8, first, (try releases.publish(ref)).?);
        try t.expectError(error.UnexpectedResult, releases.acknowledge(3));
        try t.expectError(error.AwaitingRelease, releases.publish(ref));
        try t.expectEqualSlices(u8, second, (try releases.acknowledge(ref)).?);
        try t.expect(try releases.acknowledge(ref) == null);
        try t.expect(try releases.publish(4) == null);
        try t.expectError(error.UnexpectedResult, releases.acknowledge(ref));
        try t.expect(!failing.has_induced_failure);
    };
}
