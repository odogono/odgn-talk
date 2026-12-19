//! Batch Reload exchanges. Tokens are scoped to a live Group instance.
//! Decisions and release acknowledgements borrow reserved transport space.
const std = @import("std");
const msg = @import("../message.zig");
const batch = @import("../machine/batch_reload.zig");
const GroupAllocator = @import("../machine/group_allocator.zig").GroupAllocator;
const Decision = @import("batch_decision.zig").Decision;
const env = @import("../generated/envelope.zig");
const codec = @import("../envelope_codec.zig");
const rp = @import("../request_pump.zig");
const Json = std.json.Value;
const Text = []const u8;
const eql = std.mem.eql;
const Allocator = std.mem.Allocator;
const Session = msg.Session;
const Entry = msg.GroupEntry;

pub const State = struct {
    serial: u64 = 0,
    plans: std.StringHashMapUnmanaged(*batch.Plan) = .empty,
    attempts: std.StringHashMapUnmanaged(*Attempt) = .empty,
    active: ?*Attempt = null,

    pub fn waiting(self: *State) bool {
        const attempt = self.active orelse return false;
        return attempt.decision.releases.waiting != null;
    }

    pub fn deinit(self: *State, a: Allocator) void {
        var plans = self.plans.keyIterator();
        while (plans.next()) |key| a.free(key.*);
        self.plans.deinit(a);
        var attempts = self.attempts.valueIterator();
        while (attempts.next()) |item| item.*.destroy(a);
        self.attempts.deinit(a);
    }
};

fn token(e: *Entry, kind: u8) ![]u8 {
    return std.fmt.allocPrint(e.gpa, "{c}{x}-{x}", .{ kind, e.instance, e.batch.serial + 1 });
}

fn evidence(o: *msg.Out, review: *const batch.Review) !void {
    try o.raw(",\"evidence\":");
    std.json.Stringify.value(.{ .findings = review.findings.items, .changes = review.changes.items }, .{ .emit_null_optional_fields = false }, o.w()) catch return error.OutOfMemory;
}

fn finish(s: *Session, o: *msg.Out) ![]u8 {
    try o.raw("}}");
    if (o.buf.written().len > (if (s.chunked_wasi) msg.max_message else msg.max_frame)) return error.OutOfMemory;
    return o.finish();
}

const Attempt = struct {
    decision: Decision,
    handle: Text,
    ref: i64,
    prepared: []u8 = &.{},

    fn destroy(self: *Attempt, a: Allocator) void {
        self.decision.deinit();
        a.free(self.handle);
        a.destroy(self);
    }

    pub fn reserve(self: *Attempt, stage: *batch.Stage, key: Text) !void {
        try self.decision.reserve(stage, key);
        self.prepared = try self.writePrepared(stage, self.ref);
    }

    fn writePrepared(self: *Attempt, stage: *batch.Stage, ref: i64) ![]u8 {
        const s = self.decision.releases.session;
        var o = msg.Out.init(s.gpa);
        defer o.deinit();
        try msg.beginOk(&o, ref);
        try o.raw("\"status\":\"prepared\",\"handle\":");
        try o.text(self.handle);
        try evidence(&o, &stage.evidence);
        try o.raw(",\"carried\":[");
        var comma = false;
        for (stage.changes.items, stage.evidence.changes.items) |change, diff| {
            for (diff.carried) |name| {
                for (change.fresh.variableNames(), change.fresh.variables) |n, value| {
                    if (!eql(u8, n, name)) continue;
                    if (comma) try o.raw(",");
                    comma = true;
                    try o.raw("{\"script\":");
                    try o.text(diff.script);
                    try o.raw(",\"variable\":");
                    try o.text(name);
                    try o.raw(",\"value\":");
                    try o.value(value);
                    try o.raw("}");
                    break;
                }
            }
        }
        try o.raw("]");
        return finish(s, &o);
    }
};

pub fn operation(m: Text) bool {
    inline for (env.json_messages) |entry| {
        if (comptime eql(u8, entry.reply orelse "", "reload-result")) {
            if (eql(u8, entry.name, m)) return true;
        }
    }
    return false;
}

fn preflight(s: *Session, e: *Entry, obj: Json, ref: i64) ![]u8 {
    const items = msg.field(obj, "candidates") orelse return error.InvalidValue;
    if (items != .array) return error.InvalidValue;
    const edits = try s.gpa.alloc(batch.Candidate, items.array.items.len);
    defer s.gpa.free(edits);
    for (edits, items.array.items) |*edit, item| {
        const candidate = codec.fromJson(env.ReloadCandidate, item) orelse return error.InvalidValue;
        edit.* = .{ .name = candidate.name, .source = candidate.source };
    }
    const g = &e.group.group;
    var result = try batch.Attempts.preflight(g, edits);
    defer result.evidence.deinit();
    errdefer if (result.plan) |p| batch.Attempts.discardPlan(g, p) catch unreachable;
    var out = msg.Out.init(s.gpa);
    defer out.deinit();
    try msg.beginOk(&out, ref);
    if (result.plan) |p| {
        const name = try token(e, 'p');
        errdefer s.gpa.free(name);
        try e.batch.plans.ensureUnusedCapacity(s.gpa, 1);
        try out.raw("\"status\":\"ready\",\"plan\":");
        try out.text(name);
        try evidence(&out, &result.evidence);
        const reply = try finish(s, &out);
        e.batch.plans.putAssumeCapacity(name, p);
        e.batch.serial += 1;
        return reply;
    }
    try out.raw("\"status\":\"refused\"");
    try evidence(&out, &result.evidence);
    return finish(s, &out);
}

fn prepare(s: *Session, e: *Entry, req: env.PrepareReload) ![]u8 {
    const plan = e.batch.plans.get(req.plan) orelse return error.InvalidValue;
    const a = s.gpa;
    // Six bytes per Group byte covers escaped JSON. Handles are bounded
    // hex tokens. Decision and acknowledgement frames fit a single chunk.
    if (e.name.len > (msg.max_frame - 512) / 6) return error.OutOfMemory;
    const size = 512 + 6 * e.name.len;
    try s.batch_scratch.ensureTotalCapacity(a, 16384 + size * 8);
    if (size > s.batch_frame_limit) {
        try s.batch_input.ensureTotalCapacity(a, size);
        s.batch_frame_limit = size;
    }
    try e.batch.attempts.ensureUnusedCapacity(a, 1);
    const handle = try token(e, 'h');
    errdefer a.free(handle);
    const attempt = try a.create(Attempt);
    errdefer a.destroy(attempt);
    attempt.* = .{ .decision = Decision.init(s), .handle = handle, .ref = req.ref };
    attempt.decision.traced = e.traced;
    errdefer attempt.decision.deinit();
    if (try batch.Attempts.prepareWith(&e.group.group, req.attempt, plan, attempt)) |changed| {
        var stale = changed;
        defer stale.deinit();
        var out = msg.Out.init(a);
        defer out.deinit();
        try msg.beginOk(&out, req.ref);
        try out.raw("\"status\":\"stale\"");
        try evidence(&out, &stale);
        const reply = try finish(s, &out);
        attempt.destroy(a);
        return reply;
    }
    e.batch.attempts.putAssumeCapacity(attempt.decision.releases.id, attempt);
    e.batch.serial += 1;
    e.batch.active = attempt;
    const reply = attempt.prepared;
    attempt.prepared = &.{};
    return reply;
}

pub fn dispatch(s: *Session, e: *Entry, obj: Json, ref: i64, m: Text) ![]u8 {
    const g = &e.group.group;
    try g.checkWorker();
    const previous = e.group.memory.beginStaging();
    defer GroupAllocator.endStaging(previous);
    if (eql(u8, m, "preflight-reload")) return preflight(s, e, obj, ref);
    if (eql(u8, m, "prepare-reload")) return prepare(s, e, codec.fromJson(env.PrepareReload, obj) orelse return error.InvalidValue);
    var out = msg.Out.init(s.gpa);
    defer out.deinit();
    try msg.beginOk(&out, ref);
    if (eql(u8, m, "reload-attempt")) {
        const req = codec.fromJson(env.ReloadAttempt, obj) orelse return error.InvalidValue;
        const item = e.batch.attempts.get(req.attempt) orelse return error.InvalidValue;
        if (item.decision.resolved) |choice| return s.gpa.dupe(u8, try item.decision.decide(ref, choice));
        const stage = (try g.reload_attempts.query(req.attempt)).prepared;
        return item.writePrepared(stage, ref);
    }
    try out.raw("\"status\":\"released\"");
    const reply = try finish(s, &out);
    errdefer s.gpa.free(reply);
    if (eql(u8, m, "release-reload-plan")) {
        const req = codec.fromJson(env.ReleaseReloadPlan, obj) orelse return error.InvalidValue;
        const p = e.batch.plans.get(req.plan) orelse return error.InvalidValue;
        try batch.Attempts.discardPlan(g, p);
        s.gpa.free(e.batch.plans.fetchRemove(req.plan).?.key);
    } else if (eql(u8, m, "release-reload-attempt")) {
        const req = codec.fromJson(env.ReleaseReloadAttempt, obj) orelse return error.InvalidValue;
        try batch.Attempts.release(g, req.attempt);
        e.batch.attempts.fetchRemove(req.attempt).?.value.destroy(s.gpa);
    } else return error.InvalidValue;
    return reply;
}

fn acknowledge(s: *Session, group: Text, ref: i64) ?Text {
    const e = s.groupNamed(group) orelse return null;
    const attempt = e.batch.active orelse return null;
    const reply = attempt.decision.acknowledge(ref) catch return null;
    if (attempt.decision.resolved != null) e.batch.active = null;
    return reply;
}

/// Handle only a well-formed decision or matching acknowledgement. Other
/// frames use the ordinary exchange gate and its normal error reporting.
pub fn reserved(s: *Session, frame: Text) ?Text {
    if (s.batch_scratch.capacity == 0 or s.restoring != null) return null;
    if (s.callbacks and std.mem.startsWith(u8, frame, rp.prefix ++ .{ rp.layout_fields, @backingInt(rp.Callback.release_result) })) {
        var reader: rp.Reader = .{ .data = frame[rp.prefix.len + 2 ..] };
        var fields: [2]?Text = undefined;
        reader.record(rp.fields(rp.Callback.release_result), true, &fields) catch return null;
        if (!reader.done()) return null;
        const ref = (rp.intOf(fields[0] orelse return null) catch return null) orelse return null;
        return acknowledge(s, rp.ptextOf(fields[1] orelse return null) catch return null, ref);
    }
    if (frame.len > s.batch_frame_limit or !std.unicode.utf8ValidateSlice(frame)) return null;
    var fixed = std.heap.FixedBufferAllocator.init(s.batch_scratch.allocatedSlice());
    const obj = std.json.parseFromSliceLeaky(Json, fixed.allocator(), frame, .{ .parse_numbers = false, .max_value_len = frame.len }) catch return null;
    const m = msg.asText(msg.field(obj, "m")) orelse return null;
    if (eql(u8, m, "release-result")) {
        const req = codec.fromJson(env.ReleaseResult, obj) orelse return null;
        return acknowledge(s, req.group, req.ref);
    }
    const choice: batch.Attempts.Decision = if (eql(u8, m, "publish-reload")) .publish else if (eql(u8, m, "abort-reload")) .abort else return null;
    const req = codec.fromJson(env.PublishReload, obj) orelse return null;
    const e = s.groupNamed(req.group) orelse return null;
    if (e.batch.waiting()) return null;
    s.x.load(e);
    if (s.x.open()) return null;
    var it = e.batch.attempts.valueIterator();
    while (it.next()) |item| {
        const attempt = item.*;
        if (!eql(u8, attempt.handle, req.handle)) continue;
        const reply = attempt.decision.decide(req.ref, choice) catch return null;
        if (e.batch.active == attempt and attempt.decision.resolved != null) e.batch.active = null;
        return reply;
    }
    return null;
}

// An accepted completion transfers ownership exactly once. Build its
// acknowledgement before enqueueing so allocation failure is retryable.
pub const Completion = struct {
    a: Allocator,
    reply: ?[]u8 = null,

    pub fn init(s: *Session, entry: *Entry, ref: i64) !Completion {
        if (entry.batch.active == null) return .{ .a = s.gpa };
        var out = msg.Out.init(s.gpa);
        defer out.deinit();
        try msg.beginOk(&out, ref);
        return .{ .a = s.gpa, .reply = try finish(s, &out) };
    }

    pub fn take(self: *Completion) ?[]u8 {
        const reply = self.reply;
        self.reply = null;
        return reply;
    }

    pub fn deinit(self: *Completion) void {
        if (self.reply) |reply| self.a.free(reply);
    }
};
