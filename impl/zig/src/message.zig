//! The Message Layer (spec chapter 9): the language-neutral form of the
//! embedding interface, as JSON frames over native stdio or
//! `talk_buffer`/`talk_send` in the `wasm32-wasi` build.
//! The layer is a Zig Host of talk.zig's API; a
//! Pump that reaches a Host Operation or property pauses at the crossing
//! (machine.Group.resumePump) and its `need` is the Pump's reply, which
//! the Host answers with the matching result under the same `ref`.
//!
//! Protocol errors (an unknown message, a malformed frame, an unexpected
//! `ref`) are the transport's, outside parity: they are answered
//! `{"kind":"protocol error","detail":…}` and the instance carries on.
const std = @import("std");
const sorting = @import("sort.zig");
const builtin = @import("builtin");
const model = @import("value.zig");
const display = @import("display.zig");
const encoding = @import("encoding.zig");
const machine = @import("machine/machine.zig");
const caps = machine.capabilities;
const shape_check = @import("machine/shape_check.zig");
const objects = machine.objects;
const talk = @import("talk.zig");
const standard = @import("machine/standard.zig");
const sqlite = @import("machine/sqlite.zig");
const generated_diagnostics = @import("generated/diagnostics.zig");
const analysis = @import("analysis.zig");
const binary_value = @import("binary_value.zig");
const rp = @import("request_pump.zig");
const exchange = @import("exchange.zig");
const batch_wire = @import("message/batch_wire.zig");
const need_codec = @import("need.zig");
const envelope = @import("generated/envelope.zig");
const envelope_codec = @import("envelope_codec.zig");
const message_analysis = @import("message/analysis.zig").bind(@This());
const message_binary = @import("message/binary.zig").bind(@This());

const analyzeEntryReply = message_analysis.analyzeEntryReply;
const analyzeSourceReply = message_analysis.analyzeSourceReply;
const analysisCatalogueReply = message_analysis.analysisCatalogueReply;
const messageNameReply = message_analysis.messageNameReply;
const explainReply = message_analysis.explainReply;

const BinExchange = message_binary.BinExchange;
const BinFinal = message_binary.BinFinal;
const Binding = message_binary.Binding;
pub const binReport = message_binary.binReport;
const binNeed = message_binary.binNeed;
const binNoticed = message_binary.binNoticed;
pub const binRelease = message_binary.binRelease;
const binTrace = message_binary.binTrace;
const binValue = message_binary.binValue;
const binaryPumpOk = message_binary.binaryPumpOk;
const bindingOf = message_binary.bindingOf;
const emitFinal = message_binary.emitFinal;
const endBinary = message_binary.endBinary;
const handleBinary = message_binary.handleBinary;
const holdBinary = message_binary.holdBinary;
const isBinNeed = message_binary.isBinNeed;
const pumpFailure = message_binary.pumpFailure;
const unbindGroup = message_binary.unbindGroup;

const Allocator = std.mem.Allocator;
const Value = model.Value;
const Json = std.json.Value;

/// A feature the reactor's image serves beside the Core's own: `session-v1`
/// (ADR 0180), whose Session Host is an ordinary Host over talk.h, so the
/// Core can't import it. The image's root declares it as
/// `message_extension`; other builds have none.
pub const Extension = struct {
    feature: []const u8,
    context: *anyopaque,
    /// Once the feature is negotiated, answers a frame first, or leaves it
    /// to the Core with null.
    handle: *const fn (context: *anyopaque, s: *Session, msg: Json, ref: i64, m: []const u8) ?[]u8,
};

const image_root = @import("root");
const image_extension: ?Extension = if (@hasDecl(image_root, "message_extension")) image_root.message_extension else null;
const Direct = talk.direct;

/// The largest frame a Host may write, as the harnesses measure it.
pub const max_frame: usize = 64 << 20;
pub const max_message: usize = 0x7fffffff;
pub const more_chunks: usize = 0x80000000;
const protocol_version: i64 = 1;

const quoted = encoding.quoted;

pub fn field(obj: Json, name: []const u8) ?Json {
    if (obj != .object) return null;
    return obj.object.get(name);
}

pub fn asText(j: ?Json) ?[]const u8 {
    const v = j orelse return null;
    return if (v == .string) v.string else null;
}

fn asBool(j: ?Json) ?bool {
    const v = j orelse return null;
    return if (v == .bool) v.bool else null;
}

/// An integer a frame spells, from its number text: a JSON integer, or a
/// string holding one (chapter 9's integer encoding).
pub fn asInt(j: ?Json) ?i64 {
    return envelope_codec.jsonInt(j orelse return null);
}

fn asU64(j: ?Json) ?u64 {
    const n = asInt(j) orelse return null;
    return if (n < 0) null else @intCast(n);
}

/// A Group's seed, 0 to 2^64 - 1, in chapter 9's integer encoding.
fn asSeed(j: Json) ?u64 {
    return switch (j) {
        .integer => |n| std.math.cast(u64, n),
        .number_string, .string => |t| std.fmt.parseInt(u64, t, 10) catch null,
        else => null,
    };
}

/// Writes an integer as chapter 9 encodes it: a JSON integer below 2^53,
/// else its decimal text in a string.
pub fn writeInt(w: *std.Io.Writer, n: i128) !void {
    if (@abs(n) < encoding.plain_integer_limit) {
        try w.print("{d}", .{@as(i64, @intCast(n))});
    } else {
        try w.print("\"{d}\"", .{n});
    }
}

/// A Group the Host made, by its handle.
pub const GroupEntry = struct {
    gpa: Allocator,
    name: []u8,
    group: *talk.Group,
    /// Whether replies carry `trace`.
    traced: bool,
    /// This Group instance's number in its Session. A Function Value
    /// token names it, so a Group made or restored again under the same
    /// handle refuses an earlier instance's tokens as `wrong group`.
    instance: u64 = 0,
    /// Whether `run end` reports carry `climbed` (`climb-v1`).
    climb: bool = false,
    /// Whether Pump replies list stale Function Value calls (`function-gone-v1`).
    gone: bool = false,
    /// Trace lines not yet carried by a reply, from the sink.
    pending_trace: std.ArrayList([]u8) = .empty,
    inline_trace: ?InlineTrace = null,
    /// The calls the Host answered `started`, or adopted, and hasn't
    /// answered or failed: those the Core abandons are listed in the next
    /// reply's `abandoned`, once.
    started: std.ArrayList([]u8) = .empty,
    /// `group-exchanges-v1`: this Group's exchange while another's is loaded.
    parked: Exchange = .{},
    batch: batch_wire.State = .{},

    /// Frees the entry and its Group, which no exchange may still name.
    fn destroy(e: *GroupEntry) void {
        const gpa = e.gpa;
        e.parked.deinit(gpa);
        e.batch.deinit(gpa);
        Direct.groupRelease(e.group);
        for (e.pending_trace.items) |line| gpa.free(line);
        for (e.started.items) |x| gpa.free(x);
        e.started.deinit(gpa);
        e.pending_trace.deinit(gpa);
        if (e.inline_trace) |*t| {
            t.bytes.deinit(gpa);
            for (t.diagnostics.items) |line| gpa.free(line);
            t.diagnostics.deinit(gpa);
        }
        gpa.free(e.name);
        gpa.destroy(e);
    }

    /// Remembers a call the Host is working on.
    pub fn track(e: *GroupEntry, id: []const u8) void {
        const owned = e.gpa.dupe(u8, id) catch return;
        e.started.append(e.gpa, owned) catch e.gpa.free(owned);
    }

    /// Forgets a call the Host has answered or failed.
    pub fn untrack(e: *GroupEntry, id: []const u8) void {
        for (e.started.items, 0..) |x, i| if (std.mem.eql(u8, x, id)) {
            e.gpa.free(e.started.orderedRemove(i));
            return;
        };
    }

    pub fn isAbandoned(e: *GroupEntry, id: []const u8) bool {
        const c = e.group.group.callById(id) orelse return false;
        return c.abandoned.load(.acquire);
    }

    /// Writes actual abandonments in Call order without consuming them:
    /// a reply allocation failure must leave the notification available.
    pub fn writeAbandoned(e: *GroupEntry, o: *Out) Allocator.Error!void {
        var listed: std.ArrayList([]const u8) = .empty;
        defer listed.deinit(e.gpa);
        try e.abandonedIds(&listed);
        try o.raw(",\"abandoned\":[");
        for (listed.items, 0..) |id, k| {
            if (k > 0) try o.raw(",");
            try o.text(id);
        }
        try o.raw("]");
    }

    /// Actual abandonments in Call order, borrowed from `started`.
    pub fn abandonedIds(e: *GroupEntry, listed: *std.ArrayList([]const u8)) Allocator.Error!void {
        for (e.started.items) |id| if (e.isAbandoned(id)) try listed.append(e.gpa, id);
        sorting.stable([]const u8, listed.items, {}, struct {
            fn less(_: void, x: []const u8, y: []const u8) bool {
                return machine.callOrder(x, y);
            }
        }.less);
    }

    /// A queued answer is no longer cancellable only once its Run consumes it.
    pub fn settledIds(e: *GroupEntry, listed: *std.ArrayList([]const u8)) Allocator.Error!void {
        for (e.started.items) |id| {
            const c = e.group.group.callById(id) orelse continue;
            if (!c.settlement_consumed or c.abandoned.load(.acquire)) continue;
            try listed.append(e.gpa, id);
        }
    }

    pub fn writeSettled(e: *GroupEntry, o: *Out) Allocator.Error!void {
        var listed: std.ArrayList([]const u8) = .empty;
        defer listed.deinit(e.gpa);
        try e.settledIds(&listed);
        try o.raw(",\"settled\":[");
        for (listed.items, 0..) |id, k| {
            if (k > 0) try o.raw(",");
            try o.text(id);
        }
        try o.raw("]");
    }

    /// Called only once the complete reply has been serialized successfully.
    pub fn forgetAbandoned(e: *GroupEntry) void {
        var i: usize = 0;
        while (i < e.started.items.len) {
            const c = e.group.group.callById(e.started.items[i]);
            if (c != null and (c.?.settlement_consumed or c.?.abandoned.load(.acquire))) {
                e.gpa.free(e.started.orderedRemove(i));
            } else i += 1;
        }
    }

    /// Whether the Host is still working on this call.
    pub fn holds(e: *const GroupEntry, id: []const u8) bool {
        for (e.started.items) |x| if (std.mem.eql(u8, x, id)) return true;
        return false;
    }
};

pub const Answer = need_codec.Answer;

/// The crossing a Pump paused at, until its result comes back.
const Need = struct {
    kind: exchange.Crossing,
    /// The paused Pump's Group.
    entry: *GroupEntry,
    /// When not empty, the one allocation an op's texts are slices of.
    packed_texts: []u8 = &.{},
    // An op's fields.
    call: []u8,
    script: []u8,
    run: []u8,
    segment: []u8,
    grant: []u8,
    capability: []u8,
    operation: []u8,
    mode: caps.Mode = .immediate,
    scope: []u8,
    automatic: bool = false,
    /// The Host Delivery that started the Run, or empty (ADR 0125).
    delivery: []u8 = &.{},
    /// The Run's Fuel left after the declared cost; null for an automatic
    /// call or an unlimited one.
    fuel_left: ?u64 = null,
    now: model.dates.Instant,
    args: []*Value,
    // A prop's fields.
    object_kind: []u8,
    object_id: []u8,
    prop: []u8,
    /// The value a set brings; null reads the property.
    value: ?*Value = null,
    /// An Object Collection call's `op` and selector (#1143).
    op: ?[]const u8 = null,
    selector: ?*Value = null,
    // An effect's fields, with `script`, `run`, `segment`, `grant` and
    // `now`: every enrolled Grant, the named Coordinator, and the phase.
    grants: [][]u8 = &.{},
    coordinator: ?[]u8 = null,
    phase: caps.Phase = .begin,

    pub fn release(n: *Need, gpa: Allocator) void {
        if (n.packed_texts.len != 0) {
            gpa.free(n.packed_texts);
        } else for ([_][]u8{ n.call, n.script, n.run, n.segment, n.grant, n.capability, n.operation, n.scope }) |s| gpa.free(s);
        for ([_][]u8{ n.object_kind, n.object_id, n.prop }) |s| gpa.free(s);
        for (n.grants) |g| gpa.free(g);
        gpa.free(n.grants);
        if (n.coordinator) |c| gpa.free(c);
        for (n.args) |v| v.release();
        gpa.free(n.args);
        if (n.value) |v| v.release();
        if (n.selector) |v| v.release();
        n.* = undefined;
    }
};

const layer = @This();

/// A Host-started worker exchange (`exchange.zig`): a Pump, Reload or
/// library replacement that may pause for needs and Grant releases before
/// its final reply.
pub const Exchange = exchange.Exchange(struct {
    pub const Entry = *GroupEntry;
    pub const Need = layer.Need;
    pub const Answer = layer.Answer;
    pub const Held = HeldReply;
    pub const Release = layer.Release;
    pub const Bin = BinExchange;
    pub const EffectStatus = caps.EffectStatus;

    pub fn releasePaused(e: *GroupEntry) bool {
        return e.group.group.releasePaused();
    }
    pub fn pauseForRelease(e: *GroupEntry) void {
        e.group.group.pauseForRelease();
    }
    pub fn clearReleasePause(e: *GroupEntry) void {
        e.group.group.clearReleasePause();
    }
    pub fn tracePaused(e: *GroupEntry) bool {
        return e.group.group.tracePaused();
    }
    pub fn clearTracePause(e: *GroupEntry) void {
        e.group.group.clearTracePause();
    }
    pub fn answerTaken(e: *GroupEntry) void {
        e.group.group.answerTaken();
    }
    pub fn parked(e: *GroupEntry) *Exchange {
        return &e.parked;
    }
});

/// One instance's Message Layer state: its Core, and the Handles the Host
/// holds. Created whole by `Session.init`; the wasm exports keep one in
/// `instance`.
pub const Session = struct {
    gpa: Allocator,
    core: *talk.Core,
    grants: std.ArrayList(*caps.Grant) = .empty,
    capability_handles: std.ArrayList(struct { name: []u8, definition: *caps.Capability }) = .empty,
    /// The Groups by handle, each keyed by its entry's own `name`. Nothing
    /// depends on their order, so `drop-group` swaps the last one in.
    groups: std.StringArrayHashMapUnmanaged(*GroupEntry) = .empty,
    /// The last Group instance number given out.
    instances: u64 = 0,
    /// Per-Operation and per-property Host contexts, owned here.
    op_contexts: std.ArrayList(*OpContext) = .empty,
    prop_contexts: std.ArrayList(*PropContext) = .empty,
    /// The exchange of the Group the current frame addresses. Without
    /// `group-exchanges-v1` it is the Session's only exchange; with it,
    /// each Group parks its own in its entry while another's is loaded.
    x: Exchange = .{},
    // Set only on the worker stack while advancing a prepared publication.
    batch_releases: ?*@import("message/batch_releases.zig").Releases = null,
    /// `group-exchanges-v1`: each Group has its own exchange.
    group_exchanges: bool = false,
    /// `target-holds-v1`: admit Target controls during paused crossings (#2563).
    target_holds: bool = false,
    /// `target-retirement-v1`: admit `retire-target`, with Target Holds (#2573).
    target_retirement: bool = false,
    causal_work: bool = false,
    /// `object-elements-v1`: Object Kinds may declare a collection (#1143).
    object_elements: bool = false,
    /// OOM inside a Host function, which cannot report it there.
    oom: bool = false,
    /// A `restore` waiting for its `resolve-result`.
    restoring: ?Restoring = null,
    admitting: bool = false,
    /// Opted in at hello: notify before the next callback, once across replies.
    early_abandoned: bool = false,
    crossing_trace: bool = false,
    /// A transport can serve queued inputs on the current guest stack.
    inline_io: ?*const fn ([]const u8) ?[]const u8 = null,
    inline_inputs: bool = false,
    chunked_wasi: bool = false,
    inline_active: bool = false,
    active_ref: i64 = 0,
    /// `climb-v1`: a `run end` whose message climbed says so.
    climb: bool = false,
    /// `function-gone-v1`: a Pump reply lists stale Function Value calls.
    gone: bool = false,
    /// `function-metadata-v1`: Function Values carry name, arity and source identity.
    function_metadata: bool = false,
    /// `core-message-v1`: Core-raised error maps cross as `$coreError`.
    core_errors: bool = false,
    /// `analysis-v1`: the language analysis exchanges are open.
    analysis: bool = false,
    /// `queued-inputs-v1`: Trace-silent pending Host Input queries.
    queued_inputs: bool = false,
    live_runs: bool = false,
    batch_reload: bool = false,
    batch_scratch: std.ArrayList(u8) = .empty,
    batch_input: std.ArrayList(u8) = .empty,
    batch_frame_limit: usize = 0,

    broadcast_drained: bool = false,
    reply_error: bool = false,
    /// `request-pump-fields-v1` (#1245): Request/Pump inputs may cross as
    /// binary fields-layout frames.
    request_pump: bool = false,
    /// `callbacks-fields-v1` (#1311): callback needs and results are binary.
    callbacks: bool = false,
    /// `settlements-fields-v1` (#1320): `settle-pump` carries queued settlements.
    settlements: bool = false,
    load_fields: bool = false,
    /// `queue-fields-v1` (#1374): queued Deliveries cross in binary.
    queue_fields: bool = false,
    /// Combined exchanges' correlation tokens, bound until their final reply.
    bindings: std.ArrayList(Binding) = .empty,
    /// Lifecycle contexts, owned here: one per Segment Capability, and one
    /// per named Segment Coordinator.
    effect_contexts: std.ArrayList(*EffectContext) = .empty,
    /// The image's extension, and whether `hello` negotiated it.
    extension: ?Extension = image_extension,
    extension_on: bool = false,

    /// Filter before either layout counts or separates the Reports. All
    /// payloads remain owned by the arena, including any omitted entries.
    pub fn takePumpReports(s: *Session, entry: *GroupEntry) machine.report.Reports {
        const g = &entry.group.group;
        g.accountingTail();
        var held = g.reports.take();
        if (!s.broadcast_drained) {
            var kept: usize = 0;
            for (held.list.items, 0..) |r, i| {
                if (r == .broadcast_drained) continue;
                if (kept != i) held.list.items[kept] = r;
                kept += 1;
            }
            held.list.shrinkRetainingCapacity(kept);
        }
        return held;
    }

    /// Transfer a larger reservation between frames. The frame currently
    /// being parsed may still borrow the old input buffer during prepare.
    pub fn takeInput(s: *Session, buffer: *[]u8) void {
        if (s.batch_input.capacity == 0) return;
        if (s.batch_input.capacity > buffer.len) {
            s.gpa.free(buffer.*);
            buffer.* = s.batch_input.allocatedSlice();
        } else s.batch_input.deinit(s.gpa);
        s.batch_input = .empty;
    }

    pub fn init(gpa: Allocator) ?*Session {
        const s = gpa.create(Session) catch return null;
        const core = Direct.new() orelse {
            gpa.destroy(s);
            return null;
        };
        s.* = .{ .gpa = gpa, .core = core };
        return s;
    }

    pub fn deinit(s: *Session) void {
        const gpa = s.gpa;
        s.x.deinit(gpa);
        for (s.bindings.items) |b| gpa.free(b.delivery);
        s.bindings.deinit(gpa);
        if (s.restoring) |*r| r.deinit();
        for (s.effect_contexts.items) |c| {
            if (c.coordinator) |n| gpa.free(n);
            if (c.locale) |n| gpa.free(n);
            gpa.destroy(c);
        }
        s.effect_contexts.deinit(gpa);
        for (s.groups.values()) |e| e.destroy();
        s.groups.deinit(gpa);
        s.batch_scratch.deinit(gpa);
        s.batch_input.deinit(gpa);
        s.grants.deinit(gpa);
        for (s.capability_handles.items) |h| gpa.free(h.name);
        s.capability_handles.deinit(gpa);
        for (s.op_contexts.items) |c| {
            gpa.free(c.capability);
            gpa.free(c.operation);
            gpa.destroy(c);
        }
        s.op_contexts.deinit(gpa);
        for (s.prop_contexts.items) |c| {
            gpa.free(c.kind);
            gpa.free(c.prop);
            gpa.destroy(c);
        }
        s.prop_contexts.deinit(gpa);
        Direct.coreRelease(s.core);
        gpa.destroy(s);
    }

    fn nextInstance(s: *Session) u64 {
        s.instances += 1;
        return s.instances;
    }

    pub fn groupNamed(s: *Session, name: []const u8) ?*GroupEntry {
        return s.groups.get(name);
    }

    pub fn capabilityNamed(s: *Session, name: []const u8) ?*caps.Capability {
        for (s.capability_handles.items) |h| if (std.mem.eql(u8, h.name, name)) return h.definition;
        for (s.core.definitions.items) |d| if (std.mem.eql(u8, d.name, name)) return d;
        return null;
    }
};

/// An Operation's identity, which its `op` need carries.
const OpContext = struct {
    session: *Session,
    capability: []u8,
    operation: []u8,
    mode: caps.Mode,
    before: @FieldType(caps.Operation, "before") = null,
    standard: ?standard.Which = null,
};

/// A property's identity, which its `prop` need carries.
pub const PropContext = struct {
    session: *Session,
    kind: []u8,
    prop: []u8,
};

/// A Segment Coordinator's context: a Segment Capability's own, which
/// gives each Grant its own Coordinator, or a named one, which every Grant
/// given that name shares and which its `effect` needs carry.
const EffectContext = struct {
    session: *Session,
    coordinator: ?[]u8 = null,
    shared: ?*EffectContext = null,
    locale: ?[]u8 = null,
    sqlite_binding: sqlite.Binding = .{ .database = null, .database_len = 0, .max_rows = 0 },
};

/// A Grant release the Core made, waiting to be sent as a `release` need.
pub const Release = struct {
    script: []u8,
    grant: []u8,
    reason: caps.ReleaseReason,
    now: model.dates.Instant,

    pub fn deinit(r: *Release, gpa: Allocator) void {
        gpa.free(r.script);
        gpa.free(r.grant);
    }
};

/// A reply under construction.
pub const Out = struct {
    buf: std.Io.Writer.Allocating,
    /// Whether `run end` reports carry `climbed` (`climb-v1`).
    climbed: bool = false,

    pub fn init(gpa: Allocator) Out {
        return .{ .buf = .init(gpa) };
    }
    pub fn w(o: *Out) *std.Io.Writer {
        return &o.buf.writer;
    }
    pub fn raw(o: *Out, s: []const u8) Allocator.Error!void {
        o.w().writeAll(s) catch return error.OutOfMemory;
    }
    pub fn key(o: *Out, name: []const u8) Allocator.Error!void {
        try o.text(name);
        try o.raw(":");
    }
    pub fn text(o: *Out, s: []const u8) Allocator.Error!void {
        quoted(o.w(), s) catch return error.OutOfMemory;
    }
    pub fn int(o: *Out, n: i128) Allocator.Error!void {
        writeInt(o.w(), n) catch return error.OutOfMemory;
    }
    pub fn value(o: *Out, v: *const Value) (Allocator.Error || error{NotEncodable})!void {
        return o.valueWith(v, if (handling) |s| s.core_errors else false);
    }
    /// A Value Encoding, marking Core-raised error maps only when `core_errors`.
    pub fn valueWith(o: *Out, v: *const Value, core_errors: bool) (Allocator.Error || error{NotEncodable})!void {
        const functions: ?encoding.FunctionWriter = if (handling) |s| .{ .context = s, .write = writeFunction, .core_error = core_errors } else null;
        encoding.writeWith(o.w(), v, functions) catch |e| return if (e == error.NotEncodable) error.NotEncodable else error.OutOfMemory;
    }
    /// `{"$bytes":…}`, chapter 9's byte-string encoding.
    pub fn bytesTag(o: *Out, gpa: Allocator, b: []const u8) Allocator.Error!void {
        const codec = std.base64.standard.Encoder;
        const encoded = try gpa.alloc(u8, codec.calcSize(b.len));
        defer gpa.free(encoded);
        try o.raw("{\"$bytes\":");
        try o.text(codec.encode(encoded, b));
        try o.raw("}");
    }
    pub fn instant(o: *Out, gpa: Allocator, t: model.dates.Instant) Allocator.Error!void {
        const s = model.dates.string(gpa, model.dates.fields(t), true) catch return error.OutOfMemory;
        defer gpa.free(s);
        try o.text(s);
    }
    pub fn finish(o: *Out) Allocator.Error![]u8 {
        return o.buf.toOwnedSlice();
    }
    pub fn deinit(o: *Out) void {
        o.buf.deinit();
    }
};

pub fn protocolError(gpa: Allocator, ref: i64, detail: []const u8) []u8 {
    var o = Out.init(gpa);
    defer o.deinit();
    o.raw("{\"ref\":") catch {};
    o.int(ref) catch {};
    o.raw(",\"err\":{\"kind\":\"protocol error\",\"detail\":") catch {};
    o.text(detail) catch {};
    o.raw("}}") catch {};
    return o.finish() catch @constCast("{\"ref\":0,\"err\":{\"kind\":\"protocol error\",\"detail\":\"out of memory\"}}");
}

pub fn hostError(gpa: Allocator, ref: i64, code: talk.HostErrorCode) []u8 {
    if (handling) |s| s.reply_error = true;
    if (code == .err_mailbox_full) {
        var o = Out.init(gpa);
        defer o.deinit();
        o.raw("{\"ref\":") catch {};
        o.int(ref) catch {};
        o.raw(",\"err\":{\"kind\":\"mailbox full\"}}") catch {};
        return o.finish() catch protocolError(gpa, ref, "out of memory");
    }
    var o = Out.init(gpa);
    defer o.deinit();
    const name = talk.hostCodeName(code);
    o.raw("{\"ref\":") catch {};
    o.int(ref) catch {};
    o.raw(",\"err\":{\"kind\":\"host error\",\"code\":") catch {};
    o.text(name) catch {};
    o.raw(",\"detail\":") catch {};
    o.text(name) catch {};
    o.raw("}}") catch {};
    return o.finish() catch protocolError(gpa, ref, "out of memory");
}

/// The Trace sink each Group is made with: its lines collect on the
/// entry, to be carried by the next reply when the Group traces, and to
/// give a load its diagnostics either way.
fn traceSink(context: ?*anyopaque, line: [*]const u8, len: usize) callconv(.c) void {
    const e: *GroupEntry = @ptrCast(@alignCast(context.?));
    const owned = e.gpa.dupe(u8, line[0..len]) catch return;
    e.pending_trace.append(e.gpa, owned) catch e.gpa.free(owned);
}

/// Takes the entry's collected Trace lines.
pub fn takeTrace(e: *GroupEntry) []const []u8 {
    const lines = e.pending_trace.toOwnedSlice(e.gpa) catch {
        for (e.pending_trace.items) |l| e.gpa.free(l);
        e.pending_trace.clearRetainingCapacity();
        return &.{};
    };
    e.pending_trace = .empty;
    return lines;
}

pub fn freeTrace(gpa: Allocator, lines: []const []u8) void {
    for (lines) |l| gpa.free(l);
    gpa.free(lines);
}

/// A diagnostic's message: its catalogue sentence (wording is outside
/// parity), or the code itself for a syntax error.
pub fn diagnosticMessage(code: []const u8) []const u8 {
    for (generated_diagnostics.diagnostics.diagnostic) |d| if (std.mem.eql(u8, d.code, code)) return d.raised_when;
    return code;
}

/// The `load error` reply for a refused load, from the `diag` records
/// its Trace made: `diag <unit> code="…" pos=<line>:<col> end=<line>:<col>`.
fn loadError(gpa: Allocator, ref: i64, lines: []const []u8, group: *const machine.Group) []u8 {
    if (handling) |s| s.reply_error = true;
    var o = Out.init(gpa);
    defer o.deinit();
    o.raw("{\"ref\":") catch {};
    o.int(ref) catch {};
    o.raw(",\"err\":{\"kind\":\"load error\",\"diagnostics\":[") catch {};
    var first = true;
    for (lines, 0..) |line, index| {
        if (!std.mem.startsWith(u8, line, "diag ")) continue;
        const code_at = std.mem.indexOf(u8, line, " code=\"") orelse continue;
        const unit = line[5..code_at];
        const rest = line[code_at + 7 ..];
        const code_end = std.mem.indexOfScalar(u8, rest, '"') orelse continue;
        const code = rest[0..code_end];
        const pos_at = std.mem.indexOf(u8, rest, " pos=") orelse continue;
        const at = tracePos(rest[pos_at + 5 ..]) orelse continue;
        const end_at = std.mem.indexOf(u8, rest, " end=") orelse continue;
        const end = tracePos(rest[end_at + 5 ..]) orelse continue;
        const hint = if (std.mem.eql(u8, code, "unknown name")) group.whoseHint(unit, at.line, at.col) else null;
        // A `use` line repeats a code once per Library call, each naming its
        // site, so the same record earlier counts.
        var nth: usize = 0;
        for (lines[0..index]) |earlier| {
            if (std.mem.eql(u8, earlier, line)) nth += 1;
        }
        writeDiagnostic(&o, &first, code, unit, at, end, hint, group.siteMessage(unit, at.line, at.col, code, nth));
    }
    o.raw("]}}") catch {};
    return o.finish() catch protocolError(gpa, ref, "out of memory");
}

/// The `load error` reply for a refused Library, from the Core's LoadError.
fn libraryLoadError(gpa: Allocator, ref: i64, e: *const talk.LoadError) []u8 {
    var o = Out.init(gpa);
    defer o.deinit();
    o.raw("{\"ref\":") catch {};
    o.int(ref) catch {};
    o.raw(",\"err\":{\"kind\":\"load error\",\"diagnostics\":[") catch {};
    var first = true;
    for (e.diagnostics[0..e.diagnostics_len]) |d| writeDiagnostic(&o, &first, d.code[0..d.code_len], d.unit[0..d.unit_len], .{ .line = d.line, .col = d.col }, .{ .line = d.end_line, .col = d.end_col }, null, null);
    o.raw("]}}") catch {};
    return o.finish() catch protocolError(gpa, ref, "out of memory");
}

const Pos = struct { line: i64, col: i64 };

/// A `diag` record's `<line>:<col>`, up to the next space.
fn tracePos(text: []const u8) ?Pos {
    const pos = text[0 .. std.mem.indexOfAny(u8, text, " \n") orelse text.len];
    const colon = std.mem.indexOfScalar(u8, pos, ':') orelse return null;
    const line = std.fmt.parseInt(i64, pos[0..colon], 10) catch return null;
    const col = std.fmt.parseInt(i64, pos[colon + 1 ..], 10) catch return null;
    return .{ .line = line, .col = col };
}

/// `end` is the exclusive end of its range. `whose_name` is an unknown name
/// inside a Whose Clause condition, where only the first token is a Whose
/// Key (ADR 0074).
/// `site` is a `use` line's message naming an imported call's site.
fn writeDiagnostic(o: *Out, first: *bool, code: []const u8, unit: []const u8, at: Pos, end: Pos, whose_name: ?[]const u8, site: ?[]const u8) void {
    if (!first.*) o.raw(",") catch {};
    first.* = false;
    o.raw("{\"code\":") catch {};
    o.text(code) catch {};
    o.raw(",\"message\":") catch {};
    if (whose_name) |n| {
        const hint = std.fmt.allocPrint(o.buf.allocator, "unknown name: {s}; only a Whose condition's first name is a key, so write `it's {s}`", .{ n, n }) catch null;
        defer if (hint) |h| o.buf.allocator.free(h);
        o.text(hint orelse diagnosticMessage(code)) catch {};
    } else o.text(site orelse diagnosticMessage(code)) catch {};
    o.raw(",\"unit\":") catch {};
    o.text(unit) catch {};
    o.raw(",\"line\":") catch {};
    o.int(at.line) catch {};
    o.raw(",\"col\":") catch {};
    o.int(at.col) catch {};
    o.raw(",\"endLine\":") catch {};
    o.int(end.line) catch {};
    o.raw(",\"endCol\":") catch {};
    o.int(end.col) catch {};
    o.raw("}") catch {};
}

/// Resolves `{"$object":[kind,id]}` against a Group's handles.
fn resolveObject(context: ?*anyopaque, kind: []const u8, id: []const u8) model.Error!*Value {
    const e: *GroupEntry = @ptrCast(@alignCast(context orelse return error.InvalidValue));
    for (e.group.group.objects.items) |o| {
        if (std.mem.eql(u8, o.kind.name, kind) and std.mem.eql(u8, o.id, id)) return o.value.retain();
    }
    return error.InvalidValue;
}

/// Reads a Value Encoding held in a parsed frame, against `entry`'s
/// Group (or no Group, for `add`).
pub fn decodeValue(gpa: Allocator, j: Json, entry: ?*GroupEntry) encoding.DecodeError!*Value {
    return encoding.decodeParsed(gpa, j, resolverOf(entry));
}

pub fn resolverOf(entry: ?*GroupEntry) display.Resolver {
    return .{
        .context = if (entry) |e| @ptrCast(e) else null,
        .object = if (entry != null) resolveObject else null,
        .function_token = if (entry != null) resolveFunction else null,
        .core_error = if (handling) |s| s.core_errors else false,
    };
}

/// Both Value layouts preserve the resolver's typed refusal.
pub fn decodeError(e: anyerror) talk.HostErrorCode {
    return switch (e) {
        error.OutOfMemory => .out_of_memory,
        error.WrongGroup => .wrong_group,
        else => .invalid_value,
    };
}

/// The Session whose frame `handle` is reading, which writes Function
/// Values' tokens.
var handling: ?*Session = null;

/// `{"$function": [home, display, token]}`, with name and arity appended
/// under `function-metadata-v1`. The token is the base64 of
/// `{"g": group, "i": instance, "f": code, "d": display, "c": captures}`:
/// the Group's handle and instance, the index of the value's code in it,
/// and its captures, so reading it needs nothing the Host must release.
/// The instance pins the token to the Group that made it: a restore makes
/// a new instance, whose code table is numbered afresh.
fn writeFunction(context: ?*anyopaque, w: *std.Io.Writer, v: *const Value) encoding.Error!void {
    const s: *Session = @ptrCast(@alignCast(context.?));
    if (tokenless) return writeTokenless(w, v);
    return writeFunctionWith(s, w, v, s.function_metadata);
}

/// While a Group the guest holds itself is written: no message takes its
/// Function Values back, so their tokens are empty.
var tokenless = false;

fn writeTokenless(w: *std.Io.Writer, v: *const Value) encoding.Error!void {
    const f = v.data.function;
    w.writeAll("{\"$function\":[") catch return error.WriteFailed;
    std.json.Stringify.value(f.home, .{}, w) catch return error.WriteFailed;
    w.writeAll(",") catch return error.WriteFailed;
    std.json.Stringify.value(f.display, .{}, w) catch return error.WriteFailed;
    w.writeAll(",\"\"]}") catch return error.WriteFailed;
}

// Tokens keep their original representation even when captured Functions
// cross a Session that has opted into metadata. Negotiation changes no identity.
fn writeFunctionLegacy(context: ?*anyopaque, w: *std.Io.Writer, v: *const Value) encoding.Error!void {
    return writeFunctionWith(@ptrCast(@alignCast(context.?)), w, v, false);
}

/// Where a Function Value's code is, and its token, owned by `s.gpa`.
const FunctionToken = struct { entry: *GroupEntry, index: usize, token: []u8 };

pub fn functionToken(s: *Session, v: *const Value) encoding.Error!FunctionToken {
    const f = v.data.function;
    var at: ?struct { *GroupEntry, usize } = null;
    for (s.groups.values()) |e| {
        for (e.group.group.functions.items, 0..) |code, i| if (@intFromPtr(code) == f.identity) {
            at = .{ e, i };
        };
    }
    const found = at orelse return error.NotEncodable;
    var inner: std.Io.Writer.Allocating = .init(s.gpa);
    defer inner.deinit();
    const iw = &inner.writer;
    iw.writeAll("{\"g\":") catch return error.OutOfMemory;
    std.json.Stringify.value(found[0].name, .{}, iw) catch return error.OutOfMemory;
    iw.print(",\"i\":{d},\"f\":{d},\"d\":", .{ found[0].instance, found[1] }) catch return error.OutOfMemory;
    std.json.Stringify.value(f.display, .{}, iw) catch return error.OutOfMemory;
    iw.writeAll(",\"c\":") catch return error.OutOfMemory;
    try encoding.writeWith(iw, f.captures, .{ .context = s, .write = writeFunctionLegacy, .core_error = token_core_errors });
    iw.writeAll("}") catch return error.OutOfMemory;
    const codec = std.base64.standard.Encoder;
    const token = try s.gpa.alloc(u8, codec.calcSize(inner.written().len));
    _ = codec.encode(token, inner.written());
    return .{ .entry = found[0], .index = found[1], .token = token };
}

fn writeFunctionWith(s: *Session, w: *std.Io.Writer, v: *const Value, metadata: bool) encoding.Error!void {
    const f = v.data.function;
    const found = try functionToken(s, v);
    defer s.gpa.free(found.token);
    const token = found.token;
    w.writeAll("{\"$function\":[") catch return error.WriteFailed;
    std.json.Stringify.value(f.home, .{}, w) catch return error.WriteFailed;
    w.writeAll(",") catch return error.WriteFailed;
    std.json.Stringify.value(f.display, .{}, w) catch return error.WriteFailed;
    w.writeAll(",") catch return error.WriteFailed;
    std.json.Stringify.value(token, .{}, w) catch return error.WriteFailed;
    if (metadata) {
        const code = found.entry.group.group.functions.items[found.index];
        w.writeAll(",") catch return error.WriteFailed;
        if (code.name.len == 0) {
            w.writeAll("null") catch return error.WriteFailed;
        } else std.json.Stringify.value(code.name, .{}, w) catch return error.WriteFailed;
        w.print(",{d},{d}", .{ code.required, code.total }) catch return error.WriteFailed;
        w.writeAll(",{\"$bytes\":\"") catch return error.WriteFailed;
        var encoded: [44]u8 = undefined;
        w.writeAll(std.base64.standard.Encoder.encode(&encoded, &code.unit)) catch return error.WriteFailed;
        w.writeAll("\"}") catch return error.WriteFailed;
    }
    w.writeAll("]}") catch return error.WriteFailed;
}

/// A token's captures always mark Core-raised errors, whatever was
/// negotiated: the token is this layer's own, written and read here.
const token_core_errors = true;

/// Reads a `$function` token against `context`'s Group: another Group's is
/// `wrong group`, and anything this layer didn't write is invalid.
fn resolveFunction(context: ?*anyopaque, home: []const u8, shown: []const u8, token: []const u8) encoding.DecodeError!*Value {
    _ = home;
    _ = shown;
    const e: *GroupEntry = @ptrCast(@alignCast(context orelse return error.InvalidValue));
    const gpa = e.gpa;
    const codec = std.base64.standard.Decoder;
    const raw = try gpa.alloc(u8, codec.calcSizeForSlice(token) catch return error.InvalidValue);
    defer gpa.free(raw);
    codec.decode(raw, token) catch return error.InvalidValue;
    const parsed = std.json.parseFromSlice(Json, gpa, raw, .{ .parse_numbers = false }) catch |err| return if (err == error.OutOfMemory) error.OutOfMemory else error.InvalidValue;
    defer parsed.deinit();
    const g = asText(field(parsed.value, "g")) orelse return error.InvalidValue;
    if (!std.mem.eql(u8, g, e.name)) return error.WrongGroup;
    const minted = asU64(field(parsed.value, "i") orelse return error.InvalidValue) orelse return error.InvalidValue;
    if (minted != e.instance) return error.WrongGroup;
    const index = asU64(field(parsed.value, "f") orelse return error.InvalidValue) orelse return error.InvalidValue;
    const functions = e.group.group.functions.items;
    if (index >= functions.len) return error.InvalidValue;
    const code = functions[@intCast(index)];
    const display_text = asText(field(parsed.value, "d")) orelse return error.InvalidValue;
    var captured = resolverOf(e);
    captured.core_error = token_core_errors;
    const captures = try encoding.decodeParsed(gpa, field(parsed.value, "c") orelse return error.InvalidValue, captured);
    defer captures.release();
    return model.function(gpa, code.home, display_text, @intFromPtr(code), captures);
}

pub const Invalid = error{InvalidValue};

fn costOf(j: ?Json) Invalid!caps.Cost {
    const v = j orelse return .{};
    if (v != .object) return error.InvalidValue;
    const fuel = asU64(v.object.get("fuel")) orelse return error.InvalidValue;
    const alloc = if (v.object.get("alloc")) |x| asU64(x) orelse return error.InvalidValue else 0;
    return .{ .fuel = fuel, .alloc = alloc };
}

fn modeOf(j: ?Json) Invalid!caps.Mode {
    const s = asText(j) orelse return error.InvalidValue;
    if (std.mem.eql(u8, s, "immediate")) return .immediate;
    if (std.mem.eql(u8, s, "suspending")) return .suspending;
    if (std.mem.eql(u8, s, "fire-and-forget")) return .fire_and_forget;
    return error.InvalidValue;
}

/// A Script's limits, from a load's `limits` object.
fn limitsOf(j: ?Json, out: *talk.Limits) Invalid!?*talk.Limits {
    const v = j orelse return null;
    if (v != .object) return error.InvalidValue;
    out.* = .{};
    var any = false;
    inline for (.{ .{ "fuelPerRun", "fuel_per_run" }, .{ "allocPerRun", "alloc_per_run" }, .{ "persistentState", "persistent_state" }, .{ "callDepth", "call_depth" }, .{ "patternSize", "pattern_size" }, .{ "mailboxDepth", "mailbox_depth" }, .{ "maxWaitMs", "max_wait_ms" }, .{ "maxJoin", "max_join" }, .{ "cleanupBudget", "cleanup_budget" } }) |pair| {
        if (v.object.get(pair[0])) |x| {
            const n = asInt(x) orelse return error.InvalidValue;
            if (n < 0) return error.InvalidValue;
            @field(out.*, pair[1]) = n;
            any = true;
        }
    }
    return if (any) out else null;
}

/// One Delivery's limit override, from a message's `limits` object: a
/// present key is supplied, a zero included.
fn overrideOf(j: ?Json, out: *talk.LimitOverride) Invalid!?*talk.LimitOverride {
    const v = j orelse return null;
    if (v != .object) return error.InvalidValue;
    out.* = .{};
    var any = false;
    inline for (machine.override_fields) |t| {
        if (v.object.get(t.ts)) |x| {
            const n = asInt(x) orelse return error.InvalidValue;
            if (n < 0) return error.InvalidValue;
            @field(out.*, t.field) = n;
            out.set |= t.bit;
            any = true;
        }
    }
    return if (any) out else null;
}

/// The Operation Host function of every Capability the layer defines:
/// with an answer at hand it gives it; without one it records the need
/// and defers, pausing the Pump at the crossing.
/// An answer's `charged`. An automatic call's is zero, and draws nothing:
/// any charge it tries is a Host contract failure.
fn chargeAnswer(call: *caps.Call, charged: u64) bool {
    if (call.automatic and charged == 0) return true;
    return call.charge(charged);
}

fn opCall(context: ?*anyopaque, call: *caps.Call, args: []const *Value) caps.Outcome {
    const oc: *OpContext = @ptrCast(@alignCast(context.?));
    const s = oc.session;
    if (s.x.releasePaused()) return .deferred;
    if (s.x.takeAnswer()) |answer| {
        // A result answers only an immediate Operation, started only a
        // suspending one, done only a fire-and-forget one.
        const fits = switch (answer.kind) {
            .result => oc.mode == .immediate,
            .started => oc.mode == .suspending,
            .done => oc.mode == .fire_and_forget,
            .fail, .limit, .host_error => true,
        };
        if (!fits) {
            _ = chargeAnswer(call, answer.charged);
            var copy = answer;
            copy.release(s.gpa);
            return .broken;
        }
        switch (answer.kind) {
            .result => {
                if (!chargeAnswer(call, answer.charged)) {
                    var copy = answer;
                    copy.release(s.gpa);
                    return .limited;
                }
                return .{ .value = answer.value.? };
            },
            .started => {
                if (!chargeAnswer(call, answer.charged)) return .limited;
                // The Host works on it now, until it answers or the Core
                // abandons it.
                if (s.x.runningEntry()) |e| e.track(call.id);
                return .started;
            },
            .done => {
                if (!chargeAnswer(call, answer.charged)) return .limited;
                const nothing = model.scalar(call.gpa, .nothing) catch return .broken;
                return .{ .value = nothing };
            },
            .fail => {
                if (!chargeAnswer(call, answer.charged)) {
                    var copy = answer;
                    copy.release(s.gpa);
                    return .limited;
                }
                // The Group frees a failure's text, so its allocator
                // makes it.
                const code = call.gpa.dupe(u8, answer.code) catch {
                    var copy = answer;
                    copy.release(s.gpa);
                    return .broken;
                };
                const message: ?[]const u8 = if (answer.message) |m| (call.gpa.dupe(u8, m) catch {
                    call.gpa.free(code);
                    var copy = answer;
                    copy.release(s.gpa);
                    return .broken;
                }) else null;
                const data = answer.data;
                var copy = answer;
                copy.data = null;
                copy.release(s.gpa);
                return .{ .failed = .{ .code = code, .message = message, .data = data } };
            },
            .limit => {
                _ = chargeAnswer(call, answer.charged);
                return .limited;
            },
            .host_error => {
                _ = chargeAnswer(call, answer.charged);
                return .broken;
            },
        }
    }
    // An automatic call where its crossing can't pause has no answer.
    if (!s.x.canDefer(.op) or !call.deferrable) return .broken;
    s.x.cross(need: {
        const gpa = s.gpa;
        // One allocation holds every text the need carries (#1103).
        const texts = [_][]const u8{ call.id, call.script, call.run, call.segment, call.grant, oc.capability, oc.operation, call.scope, call.delivery() };
        var total: usize = 0;
        for (texts) |t| total += t.len;
        const packed_texts = gpa.alloc(u8, total) catch return .broken;
        var slices: [texts.len][]u8 = undefined;
        var at: usize = 0;
        for (texts, &slices) |t, *slot| {
            slot.* = packed_texts[at..][0..t.len];
            @memcpy(slot.*, t);
            at += t.len;
        }
        var n: Need = .{
            .kind = .op,
            .entry = s.x.runningEntry().?,
            .packed_texts = packed_texts,
            .call = slices[0],
            .script = slices[1],
            .run = slices[2],
            .segment = slices[3],
            .grant = slices[4],
            .capability = slices[5],
            .operation = slices[6],
            .scope = slices[7],
            .delivery = slices[8],
            .now = call.now,
            .args = &.{},
            .object_kind = &.{},
            .object_id = &.{},
            .prop = &.{},
        };
        n.mode = oc.mode;
        n.automatic = call.automatic;
        n.fuel_left = if (call.automatic) null else call.left;
        const kept = gpa.alloc(*Value, args.len) catch {
            gpa.free(packed_texts);
            return .broken;
        };
        for (args, kept) |v, *slot| slot.* = v.retain();
        n.args = kept;
        break :need n;
    });
    return .deferred;
}

/// The named Segment Coordinator's context, made the first time.
fn namedCoordinator(s: *Session, name: []const u8) Allocator.Error!*EffectContext {
    for (s.effect_contexts.items) |c| if (c.coordinator) |n| if (std.mem.eql(u8, n, name)) return c;
    const owned = try s.gpa.dupe(u8, name);
    errdefer s.gpa.free(owned);
    const c = try s.gpa.create(EffectContext);
    errdefer s.gpa.destroy(c);
    c.* = .{ .session = s, .coordinator = owned };
    try s.effect_contexts.append(s.gpa, c);
    return c;
}

/// Every `store` Grant's Segment Coordinator: the one implementation's.
fn storeCoordinatorOf(context: ?*anyopaque, g: *const caps.Grant) ?caps.Coordinator {
    _ = g;
    return .{ .identity = @intFromPtr(context.?), .hook = effectHook, .context = context };
}

/// Each Grant's Segment Coordinator: its named one, or its own.
fn coordinatorOf(context: ?*anyopaque, g: *const caps.Grant) ?caps.Coordinator {
    if (g.binding) |b| {
        const ec: *EffectContext = @ptrCast(@alignCast(b));
        const shared = ec.shared orelse ec;
        return .{ .identity = @intFromPtr(shared), .hook = effectHook, .context = shared };
    }
    return .{ .identity = @intFromPtr(g), .hook = effectHook, .context = context };
}

/// A Segment lifecycle hook: the `effect-result` an `effect` need brought
/// back, or else that need, and a pause at the crossing. One that can't
/// pause has no answer, which leaves its state unknown.
fn effectHook(context: ?*anyopaque, phase: caps.Phase, sc: *const caps.SegmentContext) caps.EffectStatus {
    const ec: *EffectContext = @ptrCast(@alignCast(context.?));
    const s = ec.session;
    if (s.x.releasePaused()) return .deferred;
    if (s.x.takeEffectAnswer()) |status| return status;
    if (!s.x.canDefer(.effect) or !sc.deferrable) return .unknown;
    const gpa = s.gpa;
    var n: Need = .{
        .kind = .effect,
        .entry = s.x.runningEntry().?,
        .call = &.{},
        .script = &.{},
        .run = &.{},
        .segment = &.{},
        .grant = &.{},
        .capability = &.{},
        .operation = &.{},
        .scope = &.{},
        .now = sc.now,
        .args = &.{},
        .object_kind = &.{},
        .object_id = &.{},
        .prop = &.{},
        .phase = phase,
    };
    fill: {
        n.script = gpa.dupe(u8, sc.script) catch break :fill;
        n.run = gpa.dupe(u8, sc.run) catch break :fill;
        n.segment = gpa.dupe(u8, sc.segment) catch break :fill;
        n.grant = gpa.dupe(u8, sc.grant) catch break :fill;
        if (ec.coordinator) |c| n.coordinator = gpa.dupe(u8, c) catch break :fill;
        const names = gpa.alloc([]u8, sc.grants.len) catch break :fill;
        var made: usize = 0;
        for (sc.grants, names) |g, *x| {
            x.* = gpa.dupe(u8, g.name[0..g.name_len]) catch {
                for (names[0..made]) |y| gpa.free(y);
                gpa.free(names);
                break :fill;
            };
            made += 1;
        }
        n.grants = names;
        s.x.cross(n);
        return .deferred;
    }
    n.release(gpa);
    return .unknown;
}

/// The Grant release hook: queued, and sent as a `release` need before
/// the reply it comes before. It has no result and can't refuse.
pub fn releaseHook(context: ?*anyopaque, gc: *const caps.GrantContext) void {
    const s: *Session = @ptrCast(@alignCast(context.?));
    if (s.batch_releases) |releases| return releases.pause(gc);
    const entry = switch (s.x.route(s.inline_inputs and !s.inline_active)) {
        .inline_to => |e| e,
        .drop => return,
        .queue => null,
    };
    if (entry) |e| {
        var o = Out.init(s.gpa);
        defer o.deinit();
        o.raw("{\"need\":{\"m\":\"release\",\"script\":") catch return;
        o.text(gc.script) catch return;
        o.raw(",\"grant\":") catch return;
        o.text(gc.grant) catch return;
        o.raw(",\"reason\":") catch return;
        o.text(@tagName(gc.reason)) catch return;
        o.raw(",\"now\":") catch return;
        o.instant(s.gpa, gc.now) catch return;
        o.raw("}}") catch return;
        inlineRound(s, e, o.buf.written());
        return;
    }
    const script = s.gpa.dupe(u8, gc.script) catch return;
    const grant = s.gpa.dupe(u8, gc.grant) catch {
        s.gpa.free(script);
        return;
    };
    s.x.queue(s.gpa, .{ .script = script, .grant = grant, .reason = gc.reason, .now = gc.now }) catch {
        s.gpa.free(script);
        s.gpa.free(grant);
    };
}

fn propAnswer(s: *Session, gpa: Allocator) ?objects.Result {
    const answer = s.x.takeAnswer() orelse return null;
    switch (answer.kind) {
        .result => return .{ .value = answer.value.? },
        .done => return .done,
        .fail => {
            const code = gpa.dupe(u8, answer.code) catch {
                var copy = answer;
                copy.release(s.gpa);
                return .broken;
            };
            const message: ?[]const u8 = if (answer.message) |m| (gpa.dupe(u8, m) catch {
                gpa.free(code);
                var copy = answer;
                copy.release(s.gpa);
                return .broken;
            }) else null;
            const data = answer.data;
            var copy = answer;
            copy.data = null;
            copy.release(s.gpa);
            return .{ .failed = .{ .code = code, .message = message, .data = data } };
        },
        else => {
            var copy = answer;
            copy.release(s.gpa);
            return .broken;
        },
    }
}

pub fn propNeed(s: *Session, pc: *PropContext, o: *objects.Object, value: ?*Value) objects.Result {
    if (!s.x.canDefer(.prop)) return .broken;
    const gpa = s.gpa;
    var n: Need = .{
        .kind = .prop,
        .entry = s.x.runningEntry().?,
        .call = &.{},
        .script = &.{},
        .run = &.{},
        .segment = &.{},
        .grant = &.{},
        .capability = &.{},
        .operation = &.{},
        .scope = &.{},
        .now = .{ .seconds = 0, .micros = 0 },
        .args = &.{},
        .object_kind = &.{},
        .object_id = &.{},
        .prop = &.{},
    };
    fill: {
        n.object_kind = gpa.dupe(u8, o.kind.name) catch break :fill;
        n.object_id = gpa.dupe(u8, o.id) catch break :fill;
        n.prop = gpa.dupe(u8, pc.prop) catch break :fill;
        n.value = if (value) |v| v.retain() else null;
        s.x.cross(n);
        return .deferred;
    }
    n.release(gpa);
    return .broken;
}

/// An Object Collection call (#1143): the interim `prop` need with `prop`
/// `elements`, its `op` and, for `at` and `find`, its selector.
fn elementNeed(s: *Session, pc: *PropContext, o: *objects.Object, op: []const u8, selector: ?*Value) objects.Result {
    const r = propNeed(s, pc, o, null);
    if (r == .deferred) {
        s.x.crossing().op = op;
        s.x.crossing().selector = selector;
    } else if (selector) |v| v.release();
    return r;
}

fn elementCount(context: ?*anyopaque, gpa: Allocator, o: *objects.Object) objects.Result {
    const pc: *PropContext = @ptrCast(@alignCast(context.?));
    if (propAnswer(pc.session, gpa)) |r| return r;
    return elementNeed(pc.session, pc, o, "count", null);
}

fn elementAt(context: ?*anyopaque, gpa: Allocator, o: *objects.Object, index: i64) objects.Result {
    const pc: *PropContext = @ptrCast(@alignCast(context.?));
    if (propAnswer(pc.session, gpa)) |r| return r;
    const selector = model.scalar(pc.session.gpa, .{ .number = model.Decimal.fromInt(index) }) catch return .broken;
    return elementNeed(pc.session, pc, o, "at", selector);
}

fn elementFind(context: ?*anyopaque, gpa: Allocator, o: *objects.Object, name: []const u8) objects.Result {
    const pc: *PropContext = @ptrCast(@alignCast(context.?));
    if (propAnswer(pc.session, gpa)) |r| return r;
    const selector = model.text(pc.session.gpa, name) catch return .broken;
    return elementNeed(pc.session, pc, o, "find", selector);
}

fn propGet(context: ?*anyopaque, gpa: Allocator, o: *objects.Object) objects.Result {
    const pc: *PropContext = @ptrCast(@alignCast(context.?));
    if (propAnswer(pc.session, gpa)) |r| return r;
    return propNeed(pc.session, pc, o, null);
}

fn propSet(context: ?*anyopaque, gpa: Allocator, o: *objects.Object, v: *const Value) objects.Result {
    const pc: *PropContext = @ptrCast(@alignCast(context.?));
    if (propAnswer(pc.session, gpa)) |r| return r;
    return propNeed(pc.session, pc, o, @constCast(v));
}

/// One Operation from its declaration JSON, its Host function the
/// layer's. The Core validates mode, metering, scope and Segment-bound
/// combinations when the Capability is defined.
fn operationOf(s: *Session, capability: []const u8, j: Json, musical: bool) (Allocator.Error || Invalid)!caps.Operation {
    const a = s.core.gpa;
    if (j != .object) return error.InvalidValue;
    const name = asText(j.object.get("name")) orelse return error.InvalidValue;
    if (name.len == 0 or caps.Operation.isReservedName(name, musical)) return error.InvalidValue;
    const segment_bound = if (j.object.get("segmentBound")) |b| asBool(b) orelse return error.InvalidValue else false;
    const command = if (j.object.get("command")) |b| asBool(b) orelse return error.InvalidValue else false;
    const mode = try modeOf(j.object.get("mode"));
    const metering: ?caps.Metering = if (j.object.get("metering")) |v| try caps.Metering.parse(asText(v) orelse return error.InvalidValue) else null;
    var scope: caps.Scope = .none;
    errdefer switch (scope) {
        .none => {},
        .opens => |x| {
            a.free(x.name);
            a.free(x.abandon);
        },
        .closes => |x| a.free(x),
    };
    if (j.object.get("scope")) |given| {
        if (asText(field(given, "closes"))) |closes| {
            scope = .{ .closes = try a.dupe(u8, closes) };
        } else {
            const opens = asText(field(given, "opens")) orelse return error.InvalidValue;
            const abandon = asText(field(given, "abandon")) orelse return error.InvalidValue;
            const owned = try a.dupe(u8, opens);
            scope = .{ .opens = .{ .name = owned, .abandon = a.dupe(u8, abandon) catch {
                a.free(owned);
                return error.OutOfMemory;
            } } };
        }
    }
    var args: []*caps.Shape = &.{};
    var args_made: usize = 0;
    errdefer {
        for (args[0..args_made]) |x| x.release();
        a.free(args);
    }
    if (j.object.get("args")) |given| {
        if (given != .array) return error.InvalidValue;
        args = try a.alloc(*caps.Shape, given.array.items.len);
        for (given.array.items, args) |item, *slot| {
            slot.* = try caps.Shape.fromJson(a, item);
            args_made += 1;
        }
    }
    var result_shape: ?*caps.Shape = null;
    errdefer if (result_shape) |r| r.release();
    if (j.object.get("result")) |given| result_shape = try caps.Shape.fromJson(a, given);
    var errors: []caps.ErrorDecl = &.{};
    var errors_made: usize = 0;
    errdefer {
        for (errors[0..errors_made]) |e| {
            a.free(e.code);
            for (e.fields) |f| {
                a.free(f.key);
                f.shape.release();
            }
            a.free(e.fields);
        }
        a.free(errors);
    }
    var closed = false;
    if (j.object.get("errors")) |given| {
        if (given != .array) return error.InvalidValue;
        closed = true;
        errors = try a.alloc(caps.ErrorDecl, given.array.items.len);
        for (given.array.items, errors) |item, *slot| {
            const code = asText(field(item, "code")) orelse return error.InvalidValue;
            slot.* = .{ .code = try a.dupe(u8, code), .fields = &.{} };
            errors_made += 1;
            if (field(item, "fields")) |fs| {
                if (fs != .array) return error.InvalidValue;
                const fields = try a.alloc(caps.Field, fs.array.items.len);
                var fmade: usize = 0;
                errdefer {
                    for (fields[0..fmade]) |f| {
                        a.free(f.key);
                        f.shape.release();
                    }
                    a.free(fields);
                }
                for (fs.array.items, fields) |fitem, *fslot| {
                    const key = asText(field(fitem, "key")) orelse return error.InvalidValue;
                    const fshape_j = field(fitem, "shape") orelse return error.InvalidValue;
                    const owned_key = try a.dupe(u8, key);
                    errdefer a.free(owned_key);
                    fslot.* = .{
                        .key = owned_key,
                        .shape = try caps.Shape.fromJson(a, fshape_j),
                        .optional = asBool(field(fitem, "optional")) orelse false,
                    };
                    fmade += 1;
                }
                slot.fields = fields;
            }
        }
    }
    // Documentation for the Host Manifest only (ADR 0076): carried
    // unparsed, and refused when it isn't text / a list of text.
    var description: []const u8 = "";
    errdefer a.free(description);
    if (j.object.get("description")) |given| {
        description = try a.dupe(u8, asText(given) orelse return error.InvalidValue);
    }
    var examples: [][]const u8 = &.{};
    var examples_made: usize = 0;
    errdefer {
        for (examples[0..examples_made]) |e| a.free(e);
        a.free(examples);
    }
    if (j.object.get("examples")) |given| {
        if (given != .array) return error.InvalidValue;
        examples = try a.alloc([]const u8, given.array.items.len);
        for (given.array.items, examples) |item, *slot| {
            slot.* = try a.dupe(u8, asText(item) orelse return error.InvalidValue);
            examples_made += 1;
        }
    }
    // The Ask Word (ADR 0185): only "for", and only where a call asks.
    const ask_for = try askOf(j.object.get("ask"));
    if (ask_for and mode == .fire_and_forget) return error.InvalidValue;
    // Argument Labels (ADR 0115): a list of text, whose words and length
    // the Core checks when the Capability is defined.
    const labels = try labelsOf(a, j.object.get("labels"));
    errdefer {
        for (labels) |l| a.free(l);
        a.free(labels);
    }
    const oc = try s.gpa.create(OpContext);
    oc.* = .{
        .session = s,
        .capability = try s.gpa.dupe(u8, capability),
        .operation = try s.gpa.dupe(u8, name),
        .mode = mode,
    };
    s.op_contexts.append(s.gpa, oc) catch {
        s.gpa.free(oc.capability);
        s.gpa.free(oc.operation);
        s.gpa.destroy(oc);
        return error.OutOfMemory;
    };
    return .{
        .name = try a.dupe(u8, name),
        .args = args,
        .result = result_shape,
        .cost = try costOf(j.object.get("cost")),
        .mode = mode,
        .max_pending_ms = if (j.object.get("maxPending")) |x| asU64(x) orelse return error.InvalidValue else 0,
        .errors = errors,
        .closed_errors = closed,
        .description = description,
        .examples = examples,
        .scope = scope,
        .segment_bound = segment_bound,
        .command = command,
        .labels = labels,
        .ask_for = ask_for,
        .metering = metering,
        .host = .{ .call = opCall, .context = oc },
    };
}

/// Whether an Operation Declaration's `ask` is "for" (ADR 0185): absent is
/// `to`, and any other value is refused.
fn askOf(given: ?Json) Invalid!bool {
    const j = given orelse return false;
    return caps.parseAsk(asText(j) orelse return error.InvalidValue);
}

/// An Operation Declaration's `labels`, copied: absent is none, and
/// anything but a list of text is refused.
fn labelsOf(a: Allocator, given: ?Json) (Allocator.Error || Invalid)![]const []const u8 {
    const j = given orelse return &.{};
    if (j != .array) return error.InvalidValue;
    const out = try a.alloc([]const u8, j.array.items.len);
    var made: usize = 0;
    errdefer {
        for (out[0..made]) |l| a.free(l);
        a.free(out);
    }
    for (j.array.items, out) |item, *slot| {
        slot.* = try a.dupe(u8, asText(item) orelse return error.InvalidValue);
        made += 1;
    }
    return out;
}

/// Starts an `ok` reply; the caller writes its fields (comma-led), then
/// `finishOk` adds any Trace and closes it.
pub fn beginOk(o: *Out, ref: i64) Allocator.Error!void {
    try o.raw("{\"ref\":");
    try o.int(ref);
    try o.raw(",\"ok\":{");
}

pub fn finishOk(s: *Session, o: *Out, entry: ?*GroupEntry) []u8 {
    if (if (s.admitting) null else entry) |e| {
        e.group.flush();
        const lines = takeTrace(e);
        defer freeTrace(s.gpa, lines);
        if (e.traced and lines.len > 0) {
            // An `ok` with no other fields has just opened its brace.
            const so_far = o.buf.written();
            o.raw(if (so_far.len > 0 and so_far[so_far.len - 1] == '{') "\"trace\":[" else ",\"trace\":[") catch {};
            for (lines, 0..) |line, i| {
                if (i > 0) o.raw(",") catch {};
                o.text(line) catch {};
            }
            o.raw("]") catch {};
        }
    }
    o.raw("}}") catch {};
    return o.finish() catch oomReply();
}

const oom_text = "{\"ref\":0,\"err\":{\"kind\":\"protocol error\",\"detail\":\"out of memory\"}}";
var oom_buf: [oom_text.len]u8 = oom_text.*;
pub fn oomReply() []u8 {
    return &oom_buf;
}
/// Frees a reply `handle` made, which the OOM reply above is not.
pub fn freeReply(gpa: Allocator, reply: []u8) void {
    if (reply.ptr != &oom_buf) gpa.free(reply);
}

/// The Group a message names.
pub fn groupOf(s: *Session, msg: Json) ?*GroupEntry {
    const name = asText(field(msg, "group")) orelse return null;
    return s.groupNamed(name);
}

/// The `need` reply a paused Pump gets.
fn needReply(s: *Session, ref: i64) []u8 {
    if (s.callbacks) return binNeed(s, ref) catch oomReply();
    const n = s.x.openNeed();
    var o = Out.init(s.gpa);
    defer o.deinit();
    jsonNeed(&o, ref, @tagName(n.kind), n) catch return oomReply();
    return o.finish() catch oomReply();
}

/// `{"ref":…,"need":{"m":…,…}}`, the need's fields as need.zig lists them.
pub fn jsonNeed(o: *Out, ref: i64, m: []const u8, n: anytype) Allocator.Error!void {
    try o.raw("{\"ref\":");
    try o.int(ref);
    try o.raw(",\"need\":{\"m\":");
    try o.text(m);
    var j: JsonFields = .{ .o = o };
    j.started[0] = true;
    try need_codec.needFields(&j, n);
    try o.raw("}}");
}

/// The Reports a Pump made, taken from the Group, as chapter 9 encodes them.
fn writeReports(s: *Session, o: *Out, entry: *GroupEntry) Allocator.Error!void {
    o.climbed = entry.climb;
    // Stale Function Value calls rejected `function gone` with no report.
    const gone = entry.group.group.goneCalls();
    defer entry.group.group.clearGoneCalls();
    if (entry.gone) {
        try o.raw(",\"gone\":[");
        for (gone, 0..) |id, i| {
            if (i > 0) try o.raw(",");
            try o.raw("\"d");
            try o.int(id);
            try o.raw("\"");
        }
        try o.raw("]");
    }
    // The accounting tail first, as talk.h's report calls write it: its
    // rows for ended Runs are held in the reports being taken.
    var held = s.takePumpReports(entry);
    defer held.deinit();
    try o.raw(",");
    try writeHeld(o, &held);
}

/// The `reports` field, from reports already taken from the Group.
pub fn writeHeld(o: *Out, held: *const machine.report.Reports) Allocator.Error!void {
    try o.raw("\"reports\":[");
    for (held.list.items, 0..) |r, i| {
        if (i > 0) try o.raw(",");
        try writeReport(o, r, o.climbed);
    }
    try o.raw("]");
}

fn reportValue(o: *Out, v: *const Value) Allocator.Error!void {
    o.value(v) catch |e| switch (e) {
        error.NotEncodable => try o.raw("null"),
        error.OutOfMemory => return error.OutOfMemory,
    };
}

pub fn textList(o: *Out, xs: []const []const u8) Allocator.Error!void {
    try o.raw("[");
    for (xs, 0..) |x, i| {
        if (i > 0) try o.raw(",");
        try o.text(x);
    }
    try o.raw("]");
}

fn outcomeWord(outcome: machine.report.Outcome) []const u8 {
    return switch (outcome) {
        .completed => "completed",
        .errored => "errored",
        .limit_fault => "limit fault",
        .cancelled => "cancelled",
        .unhandled => "unhandled",
        .dropped => "dropped",
        .effect_failure => "effect failed",
    };
}

/// Each Report's fields, in order, written once for both layouts. `e` is a
/// `JsonFields` or a `BinFields`: an encoder with `key`, `text`, `int`,
/// `boolean`, `texts`, `value` (a Value Encoding field), `plain` (an error
/// record, never core-marked), `map`/`endMap` and `list`/`item`/`endList`.
pub fn reportFields(e: anytype, report: machine.report.Report, climbed: bool) Allocator.Error!void {
    switch (report) {
        .broadcast_drained => |d| {
            try e.key("broadcast");
            try e.text(d.broadcast);
            try e.key("recipients");
            try e.texts(d.recipients);
        },
        .broadcast_cancelled => |id| {
            try e.key("broadcast");
            try e.text(id);
        },
        .charge_result => |r| {
            try e.key("request");
            try e.text(r.request);
            try e.key("call");
            try e.text(r.call);
            try e.key("fuel");
            try e.int(r.fuel);
            try e.key("status");
            try e.text(@tagName(r.status));
        },
        .run_end => |r| {
            try e.key("script");
            try e.text(r.script);
            try optionalField(e, "run", r.run);
            try optionalField(e, "delivery", r.delivery);
            try optionalField(e, "broadcast", r.broadcast);
            try optionalField(e, "handler", r.handler);
            if (r.fallback) {
                try e.key("fallback");
                try e.boolean(true);
            }
            if (climbed and r.climbed) {
                try e.key("climbed");
                try e.boolean(true);
            }
            try e.key("outcome");
            try e.text(outcomeWord(r.outcome));
            if (r.result) |v| {
                try e.key("result");
                try e.value(v);
            }
            if (r.err) |v| {
                // `error` is a plain error record, not a Value Encoding
                // field, so `core-message-v1` leaves it unmarked.
                try e.key("error");
                try e.plain(v);
            }
            try optionalField(e, "limit", r.limit);
            if (r.effect) |x| {
                try e.key("effect");
                try e.map();
                try effectFields(e, x);
                try e.endMap();
            }
            if (r.cleanup_failed) |c| {
                try e.key("cleanupFailed");
                try e.map();
                if (c.code.len > 0) {
                    try e.key("code");
                    try e.text(c.code);
                } else {
                    try e.key("limit");
                    try e.text(c.limit);
                }
                try e.endMap();
            }
            if (r.at.unit.len > 0) {
                try e.key("at");
                try e.map();
                try e.key("unit");
                try e.text(r.at.unit);
                try e.key("line");
                try e.int(r.at.line);
                try e.key("col");
                try e.int(r.at.column);
                try e.key("handler");
                try e.text(r.at.handler);
                try e.key("pc");
                try e.int(r.at.pc);
                try e.endMap();
            }
            try e.key("fuel");
            try e.int(r.fuel);
            try e.key("alloc");
            try e.int(r.alloc);
        },
        .stop => |r| {
            try e.key("script");
            try e.text(r.script);
            try e.key("reason");
            try e.text(r.reason);
            try e.key("discardedRuns");
            try e.texts(r.discarded_runs);
            try e.key("droppedMessages");
            try e.texts(r.dropped_messages);
            try e.key("pendingCalls");
            try e.texts(r.pending_calls);
        },
        .unhandled => |r| {
            try e.key("delivery");
            try e.text(r.delivery);
            try e.key("message");
            try e.map();
            try e.key("name");
            try e.text(r.message);
            try e.key("args");
            try values(e, r.args);
            try e.endMap();
            if (r.target) |t| {
                try e.key("target");
                try e.value(t.value);
            }
        },
        .call_failed => |r| {
            try e.key("script");
            try e.text(r.script);
            try e.key("call");
            try e.text(r.call);
            try e.key("operation");
            try e.map();
            try e.key("capability");
            try e.text(r.capability);
            try e.key("operation");
            try e.text(r.operation);
            try e.endMap();
            try e.key("detail");
            try e.text(r.detail);
        },
        .effect_failure => |x| try effectFields(e, x),
        .decided => |r| {
            try optionalField(e, "delivery", r.delivery);
            try optionalField(e, "broadcast", r.broadcast);
            try e.key("verdict");
            try e.text(@tagName(r.verdict));
            try e.key("vetoes");
            try e.list(r.vetoes.len);
            for (r.vetoes) |v| {
                try e.item();
                try e.map();
                try e.key("script");
                try e.text(v.script);
                try e.key("run");
                try e.text(v.run);
                try e.key("reason");
                try e.value(v.reason);
                try e.endMap();
            }
            try e.endList();
            try e.key("undecided");
            try e.list(r.undecided.len);
            for (r.undecided) |u| {
                try e.item();
                try e.map();
                try e.key("script");
                try e.text(u.script);
                try e.key("run");
                try e.text(u.run);
                try e.key("outcome");
                try e.text(outcomeWord(u.outcome));
                try e.endMap();
            }
            try e.endList();
        },
        .run_started => |r| {
            try e.key("script");
            try e.text(r.script);
            try e.key("run");
            try e.text(r.run);
            try e.key("args");
            try values(e, r.args);
            try ancestryFields(e, r.ancestry);
            try optionalField(e, "delivery", r.delivery);
            try optionalField(e, "selector", r.selector);
            if (r.function) |f| {
                try e.key("fn");
                try e.value(f);
            }
        },
        .run_discarded => |r| {
            try e.key("script");
            try e.text(r.script);
            try e.key("run");
            try e.text(r.run);
            try e.key("reason");
            try e.text(r.reason);
            try ancestryFields(e, r.ancestry);
        },
        .run_accounting => |r| {
            try e.key("script");
            try e.text(r.script);
            try e.key("run");
            try e.text(r.run);
            try e.key("fuel");
            try e.int(r.fuel);
            try e.key("state");
            try e.text(@tagName(r.state));
            try ancestryFields(e, r.ancestry);
        },
        .causal_work => |r| {
            try e.key("rootDelivery");
            try e.text(r.root);
            try e.key("liveRuns");
            try e.int(r.live_runs);
            try e.key("queuedMessages");
            try e.int(r.queued_messages);
            try e.key("discardedMessages");
            try e.int(r.discarded_messages);
        },
        .host_error => |r| {
            try e.key("code");
            try e.text(r.code);
            try optionalField(e, "detail", r.detail);
            try optionalField(e, "delivery", r.delivery);
        },
    }
}

/// A text field a Report leaves out when it is empty.
fn optionalField(e: anytype, comptime name: []const u8, text: []const u8) Allocator.Error!void {
    if (text.len == 0) return;
    try e.key(name);
    try e.text(text);
}

fn values(e: anytype, vs: []const *Value) Allocator.Error!void {
    try e.list(vs.len);
    for (vs) |v| {
        try e.item();
        try e.value(v);
    }
    try e.endList();
}

fn effectFields(e: anytype, x: machine.report.EffectFailure) Allocator.Error!void {
    try e.key("script");
    try e.text(x.script);
    try e.key("run");
    try e.text(x.run);
    try e.key("grant");
    try e.text(x.grant);
    try e.key("segment");
    try e.text(x.segment);
    try e.key("phase");
    try e.text(x.phase);
    try e.key("status");
    try e.text(x.status);
    try optionalField(e, "scope", x.scope);
}

fn ancestryFields(e: anytype, a: machine.report.Ancestry) Allocator.Error!void {
    try e.key("rootDelivery");
    try e.text(a.root);
    try optionalField(e, "parentRun", a.parent_run);
    try optionalField(e, "parentCall", a.parent_call);
}

/// The JSON layout's field encoder, for Reports and Needs: an object led
/// by its `kind` or `m`.
const JsonFields = struct {
    o: *Out,
    /// Whether the open container at each depth has an entry yet.
    started: [8]bool = @splat(false),
    depth: usize = 0,

    pub fn open(j: *JsonFields, s: []const u8) Allocator.Error!void {
        try j.o.raw(s);
        j.depth += 1;
        j.started[j.depth] = false;
    }

    pub fn close(j: *JsonFields, s: []const u8) Allocator.Error!void {
        j.depth -= 1;
        try j.o.raw(s);
    }

    pub fn entry(j: *JsonFields) Allocator.Error!void {
        if (j.started[j.depth]) try j.o.raw(",");
        j.started[j.depth] = true;
    }

    pub fn key(j: *JsonFields, comptime name: []const u8) Allocator.Error!void {
        const first = !j.started[j.depth];
        j.started[j.depth] = true;
        try j.o.raw(if (first) "\"" ++ name ++ "\":" else ",\"" ++ name ++ "\":");
    }

    pub fn text(j: *JsonFields, s: []const u8) Allocator.Error!void {
        try j.o.text(s);
    }

    pub fn int(j: *JsonFields, n: i128) Allocator.Error!void {
        try j.o.int(n);
    }

    pub fn boolean(j: *JsonFields, b: bool) Allocator.Error!void {
        try j.o.raw(if (b) "true" else "false");
    }

    pub fn texts(j: *JsonFields, xs: []const []const u8) Allocator.Error!void {
        try textList(j.o, xs);
    }

    pub fn value(j: *JsonFields, v: *const Value) Allocator.Error!void {
        try reportValue(j.o, v);
    }

    pub fn plain(j: *JsonFields, v: *const Value) Allocator.Error!void {
        j.o.valueWith(v, false) catch |e| switch (e) {
            error.NotEncodable => try j.o.raw("null"),
            error.OutOfMemory => return error.OutOfMemory,
        };
    }

    pub fn map(j: *JsonFields) Allocator.Error!void {
        try j.open("{");
    }

    pub fn endMap(j: *JsonFields) Allocator.Error!void {
        try j.close("}");
    }

    pub fn list(j: *JsonFields, _: usize) Allocator.Error!void {
        try j.open("[");
    }

    pub fn item(j: *JsonFields) Allocator.Error!void {
        try j.entry();
    }

    pub fn endList(j: *JsonFields) Allocator.Error!void {
        try j.close("]");
    }

    pub fn instant(j: *JsonFields, t: model.dates.Instant) Allocator.Error!void {
        try j.o.instant(j.o.buf.allocator, t);
    }

    /// A Host Object reference: `{"$object":[kind,id]}`.
    pub fn object(j: *JsonFields, kind: []const u8, id: []const u8) Allocator.Error!void {
        try j.o.raw("{\"$object\":[");
        try j.o.text(kind);
        try j.o.raw(",");
        try j.o.text(id);
        try j.o.raw("]}");
    }

    /// A prop setter needs no flag: its `value` is present.
    pub fn setter(_: *JsonFields) Allocator.Error!void {}
};

/// The fields layout's field encoder, for Reports and Needs: a positional
/// record after its tag.
pub const BinFields = struct {
    w: *rp.Writer,
    s: *Session,

    pub fn key(b: BinFields, comptime name: []const u8) Allocator.Error!void {
        try b.w.key(name);
    }

    pub fn text(b: BinFields, s: []const u8) Allocator.Error!void {
        try b.w.ptext(s);
    }

    pub fn int(b: BinFields, n: i128) Allocator.Error!void {
        try b.w.int(n);
    }

    pub fn boolean(b: BinFields, v: bool) Allocator.Error!void {
        try b.w.boolean(v);
    }

    pub fn texts(b: BinFields, xs: []const []const u8) Allocator.Error!void {
        try b.w.ptexts(xs);
    }

    pub fn value(b: BinFields, v: *const Value) Allocator.Error!void {
        try binValue(b.w, b.s, v, b.s.core_errors);
    }

    pub fn plain(b: BinFields, v: *const Value) Allocator.Error!void {
        try binValue(b.w, b.s, v, false);
    }

    pub fn map(b: BinFields) Allocator.Error!void {
        try b.w.begin(&.{}, false);
    }

    pub fn endMap(b: BinFields) Allocator.Error!void {
        try b.w.end();
    }

    pub fn list(b: BinFields, n: usize) Allocator.Error!void {
        try b.w.list(n);
    }

    pub fn item(_: BinFields) Allocator.Error!void {}

    pub fn endList(_: BinFields) Allocator.Error!void {}

    pub fn instant(b: BinFields, t: model.dates.Instant) Allocator.Error!void {
        try b.w.instant(t);
    }

    /// A Host Object reference: its kind and id as a list.
    pub fn object(b: BinFields, kind: []const u8, id: []const u8) Allocator.Error!void {
        try b.w.list(2);
        try b.w.ptext(kind);
        try b.w.ptext(id);
    }

    /// `set` tells a setter from a getter, since Nothing is absent.
    pub fn setter(b: BinFields) Allocator.Error!void {
        try b.w.key("set");
        try b.w.boolean(true);
    }
};

pub fn reportKind(report: machine.report.Report) rp.Report {
    return switch (report) {
        inline else => |_, tag| @field(rp.Report, @tagName(tag)),
    };
}

pub fn writeReport(o: *Out, report: machine.report.Report, climbed: bool) Allocator.Error!void {
    var j: JsonFields = .{ .o = o };
    try o.raw("{\"kind\":");
    try o.text(reportKind(report).kind());
    j.started[0] = true;
    try reportFields(&j, report, climbed);
    try o.raw("}");
}

fn pumpOk(s: *Session, ref: i64, entry: *GroupEntry) []u8 {
    var o = Out.init(s.gpa);
    defer o.deinit();
    const mg = &entry.group.group;
    beginOk(&o, ref) catch return oomReply();
    o.raw("\"state\":") catch {};
    o.text(if (mg.stoppedState()) "stopped" else if (mg.rewound) "rewound" else if (mg.sliced) "sliced" else "idle") catch {};
    o.raw(",\"nextDeadline\":") catch {};
    if (mg.nextInstant()) |at| {
        o.instant(s.gpa, at) catch return oomReply();
    } else o.raw("null") catch {};
    o.raw(",\"fuelUsed\":") catch {};
    o.int(mg.pump_fuel) catch {};
    writeReports(s, &o, entry) catch return oomReply();
    return finishOk(s, &o, entry);
}

const PumpStart = enum { start, resume_pump, resume_crossing };

/// Runs or resumes a Pump until it ends or pauses at a crossing, and
/// writes its reply.
pub fn runPump(s: *Session, ref: i64, entry: *GroupEntry, how: PumpStart, now: model.dates.Instant, slice: u64, cap: u64) []u8 {
    defer s.x.stop(s.gpa);
    if (entry.group.memory.refused) return pumpFailure(s, ref, entry, .out_of_memory);
    s.x.start(entry, .pump);
    const mg = &entry.group.group;
    mg.observe_crossings = s.crossing_trace and entry.traced;
    // Load/change-code workers still need the sink for diagnostics when
    // Trace is disabled. A Pump has no load diagnostics: avoid formatting
    // and retaining records that finishOk would immediately discard.
    const trace = if (!entry.traced) mg.setTrace(null) else null;
    defer if (!entry.traced) {
        _ = mg.setTrace(trace);
    };
    // The Host names calls only by id and has heard of every retired one
    // it isn't still working on. Between Pumps every Run is live, so none
    // borrows a released id (#1322).
    if (how == .start) mg.waits.releaseRetired(mg.gpa, entry, mg.liveRuns());
    switch (how) {
        .start => mg.pumpWith(now, slice, cap) catch |e| return pumpFailure(s, ref, entry, talk.status(e)),
        .resume_pump => mg.resumePump() catch |e| return pumpFailure(s, ref, entry, talk.status(e)),
        .resume_crossing => mg.resumePumpAnswering() catch |e| return pumpFailure(s, ref, entry, talk.status(e)),
    }
    entry.group.flush();
    if (mg.pumpPaused()) return pausedReply(s, ref);
    if (s.x.bin != null) return holdBinary(s, ref, entry, binaryPumpOk(s, entry) catch {
        endBinary(s);
        return oomReply();
    });
    return holdForReleases(s, ref, entry, pumpOk(s, ref, entry), .ok);
}

/// A worker paused under `ref`: its need, behind any Grant releases; the
/// crossing's Trace; or a release that was the only reason it paused, whose
/// acknowledgement resumes the worker.
fn pausedReply(s: *Session, ref: i64) []u8 {
    const entry = s.x.entry.?;
    switch (s.x.pause(ref)) {
        .need => {
            const reply = holdForReleases(s, ref, entry, needReply(s, ref), .outer);
            return if (s.crossing_trace) withTrace(s, entry, reply) else reply;
        },
        .trace => {
            // The worker still owns this exchange until trace-result.
            // Unlike a final reply, this must not clear its entry.
            var o = Out.init(s.gpa);
            defer o.deinit();
            o.raw("{\"ref\":") catch return oomReply();
            o.int(ref) catch return oomReply();
            o.raw(",\"need\":{\"m\":\"trace\"}}") catch return oomReply();
            const reply = o.finish() catch return oomReply();
            return withTrace(s, entry, withAbandoned(s, entry, reply, .outer));
        },
        .release => return releaseNeed(s, ref),
    }
}

/// Opt-in outer Trace for needs and errors. Consumed only after the complete
/// envelope is allocated; legacy final-ok Trace remains unchanged.
pub fn withTrace(s: *Session, entry: *GroupEntry, reply: []u8) []u8 {
    if (reply.ptr == &oom_buf or !entry.traced) return reply;
    entry.group.flush();
    return withBufferedTrace(s, entry, reply);
}

// A failed restore has already released its Group, but its Trace belongs
// to the error reply just as a successful restore's does.
fn withBufferedTrace(s: *Session, entry: *GroupEntry, reply: []u8) []u8 {
    if (reply.ptr == &oom_buf or !entry.traced or entry.pending_trace.items.len == 0) return reply;
    if (isBinNeed(reply)) {
        // The need's last field is its Trace, written Nothing.
        var w = rp.Writer.init(s.gpa);
        defer w.deinit();
        w.raw(reply[0 .. reply.len - 1]) catch return oomReply();
        binTrace(&w, entry.pending_trace.items) catch return oomReply();
        const emitted = w.finish() catch return oomReply();
        freeReply(s.gpa, reply);
        freeTrace(s.gpa, takeTrace(entry));
        return emitted;
    }
    defer freeReply(s.gpa, reply);
    var o = Out.init(s.gpa);
    defer o.deinit();
    o.raw(reply[0 .. reply.len - 1]) catch return oomReply();
    o.raw(",\"trace\":[") catch return oomReply();
    for (entry.pending_trace.items, 0..) |line, i| {
        if (i > 0) o.raw(",") catch return oomReply();
        o.text(line) catch return oomReply();
    }
    o.raw("]}") catch return oomReply();
    const emitted = o.finish() catch return oomReply();
    freeTrace(s.gpa, takeTrace(entry));
    return emitted;
}

const ReplyFields = enum { ok, outer, plain };
const HeldReply = struct {
    frame: []u8,
    entry: *GroupEntry,
    fields: ReplyFields,
    /// A binary exchange's final reply, assembled when it is sent.
    bin: ?BinFinal = null,

    pub fn deinit(h: *HeldReply, gpa: Allocator) void {
        gpa.free(h.frame);
        if (h.bin) |*b| b.deinit(gpa);
    }
};

/// Attach abandonment only to the reply being emitted, after release ordering
/// is settled. A held reply must not consume notifications before its release.
fn withAbandoned(s: *Session, entry: *GroupEntry, reply: []u8, fields: ReplyFields) []u8 {
    if (reply.ptr == &oom_buf or fields == .plain or (fields == .outer and !s.early_abandoned)) return reply;
    if (isBinNeed(reply)) {
        const emitted = binNoticed(s, entry, reply) catch return oomReply();
        freeReply(s.gpa, reply);
        entry.forgetAbandoned();
        return emitted;
    }
    defer freeReply(s.gpa, reply);
    var o = Out.init(s.gpa);
    defer o.deinit();
    // Builders close either the ok object plus its envelope, or just the
    // envelope after an interim need / error. Preserve all existing fields.
    const closes: usize = if (fields == .ok) 2 else 1;
    o.raw(reply[0 .. reply.len - closes]) catch return oomReply();
    entry.writeAbandoned(&o) catch return oomReply();
    if (s.crossing_trace) entry.writeSettled(&o) catch return oomReply();
    o.raw(reply[reply.len - closes ..]) catch return oomReply();
    const emitted = o.finish() catch return oomReply();
    entry.forgetAbandoned();
    return emitted;
}

/// Sends queued Grant releases before `reply`, holding its abandonment
/// notifications until the first reply actually reaches the Host.
pub fn holdForReleases(s: *Session, ref: i64, entry: *GroupEntry, reply: []u8, fields: ReplyFields) []u8 {
    if (!s.x.hold(ref, .{ .frame = reply, .entry = entry, .fields = fields })) return withAbandoned(s, entry, reply, fields);
    return releaseNeed(s, ref);
}

pub fn releaseNeed(s: *Session, ref: i64) []u8 {
    const r = s.x.nextRelease().*;
    if (s.callbacks) {
        const frame = binRelease(s, ref, r) catch return oomReply();
        return withAbandoned(s, s.x.releasing(), frame, .outer);
    }
    var o = Out.init(s.gpa);
    defer o.deinit();
    jsonNeed(&o, ref, "release", r) catch return oomReply();
    return withAbandoned(s, s.x.releasing(), o.finish() catch return oomReply(), .outer);
}

/// `release-result`: the next release, the held reply, or the worker that
/// paused for the releases.
fn releaseResultReply(s: *Session, ref: i64) []u8 {
    switch (s.x.releaseAcknowledged(s.gpa)) {
        .next_release => return releaseNeed(s, ref),
        .resume_worker => |r| return goOn(s, ref, r),
        .reply => |reply| {
            if (reply.bin) |fin| {
                s.gpa.free(reply.frame);
                return emitFinal(s, reply.entry, ref, fin, true);
            }
            return withAbandoned(s, reply.entry, reply.frame, reply.fields);
        },
    }
}

/// Parses a JSON result only after the frame has passed the exchange gate.
fn answerNeed(s: *Session, msg: Json, ref: i64, kind: exchange.Result) []u8 {
    const entry = if (kind == .release) null else s.x.openNeed().entry;
    const result = need_codec.readJson(s.gpa, kind, msg, .{ .resolver = resolverOf(entry), .function_metadata = s.function_metadata }) catch |err| return resultError(s, ref, err, switch (kind) {
        .prop => "a prop-result with no outcome",
        .op => "an op-result with no outcome",
        else => unreachable,
    });
    return resumeResult(s, ref, result);
}

/// Both layout parsers return one result, then one mapping owns the Answer.
pub fn resumeResult(s: *Session, ref: i64, result: need_codec.Result) []u8 {
    return switch (result) {
        .callback => |callback| resumeNeed(s, ref, need_codec.answer(s.gpa, callback) catch return hostError(s.gpa, ref, .out_of_memory)),
        .effect => |status| goOn(s, ref, s.x.effectAnswered(s.gpa, status)),
        .release => releaseResultReply(s, ref),
    };
}

pub fn resultError(s: *Session, ref: i64, err: anyerror, no_outcome: []const u8) []u8 {
    return switch (err) {
        error.NoOutcome => protocolError(s.gpa, ref, no_outcome),
        error.UnknownOutcome => protocolError(s.gpa, ref, "a callback result with an unknown outcome"),
        error.Malformed => protocolError(s.gpa, ref, "malformed binary frame"),
        else => hostError(s.gpa, ref, decodeError(err)),
    };
}

/// Hands the paused Pump its need's answer and resumes it.
fn resumeNeed(s: *Session, ref: i64, answer: Answer) []u8 {
    return goOn(s, ref, s.x.answered(s.gpa, answer));
}

fn helloReply(s: *Session, ref: i64) []u8 {
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    const v = talk.versions;
    o.raw("\"language\":") catch {};
    o.text(v.language) catch {};
    o.raw(",\"costModel\":") catch {};
    o.text(v.cost_model) catch {};
    o.raw(",\"unicode\":") catch {};
    o.text(v.unicode) catch {};
    o.raw(",\"core\":") catch {};
    o.text(v.core) catch {};
    o.raw(",\"saveFormat\":") catch {};
    o.text(v.save_format) catch return oomReply();
    o.raw(",\"features\":[\"paused-inputs-v1\",\"abandoned-before-needs-v1\",\"crossing-trace-v1\",\"climb-v1\",\"function-gone-v1\",\"function-metadata-v1\",\"core-message-v1\",\"standard-refinements-v1\",\"restore-bindings-v1\",\"analysis-v1\",\"group-exchanges-v1\",\"object-elements-v1\",\"queued-inputs-v1\",\"live-runs-v1\",\"batch-reload-v1\"") catch return oomReply();
    o.raw(",\"target-holds-v1\",\"target-retirement-v1\",\"cancel-causal-work-v1\",\"broadcast-drained-v1\"") catch return oomReply();
    if (builtin.target.os.tag == .wasi) o.raw(",\"chunked-wasi-v1\"") catch return oomReply();
    if (s.inline_io != null) o.raw(",\"inline-inputs-v1\"") catch return oomReply();
    if (s.extension) |e| {
        o.raw(",") catch return oomReply();
        o.text(e.feature) catch return oomReply();
    }
    o.raw(",\"" ++ rp.feature_fields ++ "\",\"" ++ rp.feature_callbacks ++ "\",\"" ++ rp.feature_settlements ++ "\",\"" ++ rp.feature_load ++ "\",\"" ++ rp.feature_queue ++ "\"]") catch return oomReply();
    return finishOk(s, &o, null);
}

fn kindName(v: *const Value) []const u8 {
    return switch (v.data) {
        .nothing => "nothing",
        .bool => "boolean",
        .number => "number",
        .quantity => "quantity",
        .text => "text",
        .bytes => "bytes",
        .list => "list",
        .map => "map",
        .range => "range",
        .civil_date => "civil date",
        .instant => "instant",
        .pattern => "pattern",
        .object => "object",
        .function => "function",
        .path => "path",
    };
}

/// `add`: the `+` rules outside a Run. A failure is `fail` inside `ok`;
/// a value that does not decode is a host error.
fn addReply(s: *Session, msg: Json, ref: i64) []u8 {
    const gpa = s.gpa;
    const aj = field(msg, "a") orelse return hostError(gpa, ref, .invalid_value);
    const bj = field(msg, "b") orelse return hostError(gpa, ref, .invalid_value);
    const a = decodeValue(gpa, aj, null) catch |e| return hostError(gpa, ref, if (e == error.OutOfMemory) .out_of_memory else .invalid_value);
    defer a.release();
    const b = decodeValue(gpa, bj, null) catch |e| return hostError(gpa, ref, if (e == error.OutOfMemory) .out_of_memory else .invalid_value);
    defer b.release();
    var o = Out.init(gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    const r = model.arithmetic(gpa, .add, a, b) catch |e| {
        const code: []const u8 = switch (e) {
            error.IncompatibleUnits => "incompatible units",
            error.Overflow => "overflow",
            error.OutOfMemory => return hostError(gpa, ref, .out_of_memory),
            else => "wrong kind",
        };
        o.raw("\"fail\":{\"code\":") catch {};
        o.text(code) catch {};
        o.raw(",\"message\":") catch {};
        o.text(code) catch {};
        o.raw(",\"data\":{") catch {};
        if (std.mem.eql(u8, code, "wrong kind")) {
            const bad = if (a.data != .number and a.data != .quantity) a else b;
            o.raw("\"expected\":\"number\",\"got\":") catch {};
            o.text(kindName(bad)) catch {};
            o.raw(",\"value\":") catch {};
            o.value(bad) catch {};
        }
        o.raw("}}") catch {};
        return finishOk(s, &o, null);
    };
    defer r.release();
    o.raw("\"value\":") catch {};
    o.value(r) catch return oomReply();
    return finishOk(s, &o, null);
}

// Adapter declarations retain their own raw-argument Host functions. Only the
// fixed factory's precharge/result/failure refinements are borrowed.
fn adapterBefore(a: Allocator, op: *const caps.Operation, args: []const *Value, binding: ?*anyopaque) Allocator.Error!?caps.Problem {
    const oc: *OpContext = @ptrCast(@alignCast(op.host.context.?));
    var translated = binding;
    if (binding) |b| {
        const ec: *EffectContext = @ptrCast(@alignCast(b));
        if (oc.standard == .locale) return standard.localeCheck(a, op, args, ec.locale orelse "und");
        if (oc.standard == .sqlite) translated = &ec.sqlite_binding;
    }
    return oc.before.?(a, op, args, translated);
}

fn adapterStandardOperation(s: *Session, capability: []const u8, which: standard.Which, j: Json) (Allocator.Error || Invalid)!caps.Operation {
    const name = asText(field(j, "name")) orelse return error.InvalidValue;
    for (standard.operations(which)) |n| {
        if (std.mem.eql(u8, n, name)) break;
    } else return error.InvalidValue;
    // Store includes the Core-only any-Quantity Shape. Other adapters retain
    // their public factory Shapes, including optional user option values.
    var op = if (which == .store) try standard.declare(s.core.gpa, which, name) else try operationOf(s, capability, j, false);
    errdefer op.deinit(s.core.gpa);
    if (which != .store) {
        var template = try standard.declare(s.core.gpa, which, name);
        const errors = op.errors;
        op.errors = template.errors;
        template.errors = errors;
        op.before = template.before;
        op.after = template.after;
        op.catalogue_errors = true;
        template.deinit(s.core.gpa);
    }
    op.cost = try costOf(field(j, "cost"));
    op.command = asBool(field(j, "command")) orelse false;
    const oc = if (which == .store) try newOpContext(s, capability, name) else @as(*OpContext, @ptrCast(@alignCast(op.host.context.?)));
    oc.mode = op.mode;
    oc.standard = which;
    oc.before = op.before;
    op.host = .{ .call = opCall, .context = oc };
    if (op.before != null) op.before = adapterBefore;
    return op;
}

pub fn defineCapabilityReply(s: *Session, msg: Json, ref: i64) []u8 {
    const name = asText(field(msg, "name")) orelse return hostError(s.gpa, ref, .invalid_value);
    const explicit_handle = field(msg, "handle");
    const wire_handle = if (explicit_handle) |h| asText(h) orelse return hostError(s.gpa, ref, .invalid_value) else name;
    if (name.len == 0 or wire_handle.len == 0) return hostError(s.gpa, ref, .invalid_value);
    if (s.capabilityNamed(wire_handle) != null) return hostError(s.gpa, ref, .name_reused);
    const lifecycle = asBool(field(msg, "segmentLifecycle")) orelse false;
    const releasing = asBool(field(msg, "release")) orelse false;
    const musical = asBool(field(msg, "musicalClock")) orelse false;
    const ops_j = field(msg, "ops") orelse return hostError(s.gpa, ref, .invalid_value);
    if (ops_j != .array) return hostError(s.gpa, ref, .invalid_value);
    const which: ?standard.Which = if (field(msg, "standard")) |v| std.meta.stringToEnum(standard.Which, asText(v) orelse return hostError(s.gpa, ref, .invalid_value)) orelse return hostError(s.gpa, ref, .invalid_value) else null;
    if (which != null and musical) return hostError(s.gpa, ref, .invalid_value);
    if (which) |w| {
        switch (w) {
            .calendar, .locale, .store, .sqlite, .user, .http, .peer => {},
            else => return hostError(s.gpa, ref, .invalid_value),
        }
        if (w == .http) {
            // The server Operations, `fetch`, or all four, each once.
            var seen: [4]bool = @splat(false);
            for (ops_j.array.items) |item| {
                const op = asText(field(item, "name")) orelse return hostError(s.gpa, ref, .invalid_value);
                const i = for (standard.operations(w), 0..) |n, i| {
                    if (std.mem.eql(u8, n, op)) break i;
                } else return hostError(s.gpa, ref, .invalid_value);
                if (seen[i]) return hostError(s.gpa, ref, .invalid_value);
                seen[i] = true;
            }
            if (!standard.validHttpSubset(seen)) return hostError(s.gpa, ref, .invalid_value);
        } else if (ops_j.array.items.len != standard.operations(w).len) return hostError(s.gpa, ref, .invalid_value);
    }
    const a = s.core.gpa;
    var installed = false;
    const owned_handle = s.gpa.dupe(u8, wire_handle) catch return hostError(s.gpa, ref, .out_of_memory);
    defer if (!installed) s.gpa.free(owned_handle);
    s.capability_handles.ensureUnusedCapacity(s.gpa, 1) catch return hostError(s.gpa, ref, .out_of_memory);
    const ops = a.alloc(caps.Operation, ops_j.array.items.len) catch return hostError(s.gpa, ref, .out_of_memory);
    var made: usize = 0;
    defer if (!installed) {
        for (ops[0..made]) |op| op.deinit(a);
        a.free(ops);
    };
    for (ops_j.array.items, ops) |item, *slot| {
        slot.* = (if (which) |w| adapterStandardOperation(s, wire_handle, w, item) else operationOf(s, wire_handle, item, musical)) catch |e| {
            return hostError(s.gpa, ref, if (e == error.OutOfMemory) .out_of_memory else .invalid_value);
        };
        made += 1;
    }
    // A Segment Capability gives each Grant its own Coordinator, unless
    // the Grant names a shared one; its hooks reach the Host as `effect`
    // needs, and its release hook as `release` needs.
    var coordinator_of: ?caps.CoordinatorOf = null;
    if (lifecycle) {
        const own = s.gpa.create(EffectContext) catch return hostError(s.gpa, ref, .out_of_memory);
        own.* = .{ .session = s };
        s.effect_contexts.append(s.gpa, own) catch {
            s.gpa.destroy(own);
            return hostError(s.gpa, ref, .out_of_memory);
        };
        coordinator_of = .{ .call = coordinatorOf, .context = own };
    }
    const release: ?caps.ReleaseHook = if (releasing) .{ .call = releaseHook, .context = s } else null;
    var def: ?*caps.Capability = null;
    const code = s.core.registerCapability(name, ops, .{
        .coordinator_of = coordinator_of,
        .release = release,
        .musical = musical,
        .unique_name = explicit_handle == null,
    }, &def);
    if (code != .ok) return hostError(s.gpa, ref, code);
    s.capability_handles.appendAssumeCapacity(.{ .name = owned_handle, .definition = def.? });
    installed = true;
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    return finishOk(s, &o, null);
}

fn grantReply(s: *Session, msg: Json, ref: i64) []u8 {
    const capability = asText(field(msg, "capability")) orelse return hostError(s.gpa, ref, .invalid_value);
    const def = s.capabilityNamed(capability) orelse return hostError(s.gpa, ref, .invalid_value);
    // A named Segment Coordinator, shared by every Grant given the name,
    // rides on the Grant's binding.
    var binding: ?*anyopaque = null;
    if (field(msg, "coordinator")) |j| {
        const named = asText(j) orelse return hostError(s.gpa, ref, .invalid_value);
        if (def.coordinator_of == null) return hostError(s.gpa, ref, .invalid_value);
        binding = namedCoordinator(s, named) catch return hostError(s.gpa, ref, .out_of_memory);
    }
    if (field(msg, "locale") != null or field(msg, "maxRows") != null) {
        const ec = s.gpa.create(EffectContext) catch return hostError(s.gpa, ref, .out_of_memory);
        ec.* = .{ .session = s, .shared = if (binding) |b| @ptrCast(@alignCast(b)) else null };
        s.effect_contexts.append(s.gpa, ec) catch {
            s.gpa.destroy(ec);
            return hostError(s.gpa, ref, .out_of_memory);
        };
        if (field(msg, "locale")) |v| ec.locale = s.gpa.dupe(u8, asText(v) orelse return hostError(s.gpa, ref, .invalid_value)) catch return hostError(s.gpa, ref, .out_of_memory);
        if (field(msg, "maxRows")) |v| {
            const rows = asInt(v) orelse return hostError(s.gpa, ref, .invalid_value);
            if (rows < 0 or rows > sqlite.max_whole) return hostError(s.gpa, ref, .invalid_value);
            ec.sqlite_binding.max_rows = rows;
        }
        binding = ec;
    }
    var grant: ?*caps.Grant = null;
    const ops_j = field(msg, "ops") orelse return hostError(s.gpa, ref, .invalid_value);
    const code = blk: {
        if (asText(ops_j)) |word| {
            if (!std.mem.eql(u8, word, "all")) return hostError(s.gpa, ref, .invalid_value);
            break :blk Direct.grantAll(def, binding, &grant);
        }
        if (ops_j != .array) return hostError(s.gpa, ref, .invalid_value);
        const names = s.gpa.alloc(?[*]const u8, ops_j.array.items.len) catch return hostError(s.gpa, ref, .out_of_memory);
        defer s.gpa.free(names);
        const lens = s.gpa.alloc(usize, ops_j.array.items.len) catch return hostError(s.gpa, ref, .out_of_memory);
        defer s.gpa.free(lens);
        for (ops_j.array.items, names, lens) |item, *n, *l| {
            const t = asText(item) orelse return hostError(s.gpa, ref, .invalid_value);
            n.* = t.ptr;
            l.* = t.len;
        }
        break :blk Direct.grant(def, if (names.len == 0) null else names.ptr, if (lens.len == 0) null else lens.ptr, names.len, binding, &grant);
    };
    if (code != .ok) return hostError(s.gpa, ref, code);
    s.grants.append(s.gpa, grant.?) catch return hostError(s.gpa, ref, .out_of_memory);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw("\"grant\":") catch {};
    o.int(@intCast(s.grants.items.len)) catch {};
    return finishOk(s, &o, null);
}

fn newGroupReply(s: *Session, msg: Json, ref: i64) []u8 {
    const code = createGroup(s, msg);
    if (code != .ok) return hostError(s.gpa, ref, code);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    const handle_name = asText(field(msg, "group")) orelse asText(field(msg, "name")).?;
    return finishOk(s, &o, s.groupNamed(handle_name));
}

pub fn createGroup(s: *Session, msg: Json) talk.HostErrorCode {
    const group_handle = asText(field(msg, "group")) orelse asText(field(msg, "name")) orelse return .invalid_value;
    const name = asText(field(msg, "name")) orelse group_handle;
    if (s.groupNamed(group_handle) != null) return .name_reused;
    const entry = s.gpa.create(GroupEntry) catch return .out_of_memory;
    entry.* = .{
        .gpa = s.gpa,
        .name = s.gpa.dupe(u8, group_handle) catch {
            s.gpa.destroy(entry);
            return .out_of_memory;
        },
        .group = undefined,
        .traced = asBool(field(msg, "trace")) orelse false,
        .instance = s.nextInstance(),
        .climb = s.climb,
        .gone = s.gone,
    };
    var group: ?*talk.Group = null;
    // No physical cap below the runtime's: over WASI the Host's store
    // limit is the backstop, as it is for the Go reactor, and the logical
    // budgets still charge every Run.
    const seed: u64 = if (field(msg, "seed")) |j| asSeed(j) orelse {
        s.gpa.free(entry.name);
        s.gpa.destroy(entry);
        return .invalid_value;
    } else 0;
    const options: talk.GroupOptions = .{ .name = name.ptr, .name_len = name.len, .trace = traceSink, .trace_context = entry, .memory_cap = std.math.maxInt(usize), .seed = seed };
    const code = Direct.newGroup(s.core, &options, &group);
    if (code != .ok) {
        s.gpa.free(entry.name);
        s.gpa.destroy(entry);
        return code;
    }
    entry.group = group.?;
    if (s.inline_inputs) {
        entry.inline_trace = .{ .session = s, .entry = entry };
        if (entry.traced) _ = entry.group.group.setTrace(&entry.inline_trace.?.writer);
        entry.group.group.host_poll = inlinePoll;
        entry.group.group.host_poll_context = &entry.inline_trace.?;
    }
    s.groups.put(s.gpa, entry.name, entry) catch {
        entry.destroy();
        return .out_of_memory;
    };
    return .ok;
}

/// Loads a typed Load of either layout; the C options map its fields one
/// line each.
fn loadReply(s: *Session, ref: i64, load: ?envelope.Load) []u8 {
    const ld = load orelse return hostError(s.gpa, ref, .invalid_value);
    const entry = s.groupNamed(ld.group) orelse return hostError(s.gpa, ref, .invalid_value);
    const name = ld.name;
    const source = ld.source;
    // An Object this Group never made is another Group's handle, which a
    // binding can name only by a placeholder: it is refused as wrong group.
    var foreign = false;
    const owner = if (ld.owner) |j| objectOf(entry, j) else null;
    const foreign_owner = ld.owner != null and owner == null;
    var load_objects: []talk.LoadObject = &.{};
    defer s.gpa.free(load_objects);
    var bound: usize = 0;
    if (ld.objects) |given| {
        if (given != .object) return hostError(s.gpa, ref, .invalid_value);
        load_objects = s.gpa.alloc(talk.LoadObject, given.object.count()) catch return hostError(s.gpa, ref, .out_of_memory);
        for (given.object.keys(), given.object.values()) |k, v| {
            const object = objectOf(entry, v) orelse {
                foreign = true;
                continue;
            };
            load_objects[bound] = .{ .name = k.ptr, .name_len = k.len, .object = object };
            bound += 1;
        }
    }
    var load_grants: []talk.LoadGrant = &.{};
    defer s.gpa.free(load_grants);
    if (ld.grants) |g| {
        if (g != .object) return hostError(s.gpa, ref, .invalid_value);
        load_grants = s.gpa.alloc(talk.LoadGrant, g.object.count()) catch return hostError(s.gpa, ref, .out_of_memory);
        for (g.object.keys(), g.object.values(), load_grants) |k, v, *slot| {
            const h = asInt(v) orelse return hostError(s.gpa, ref, .invalid_value);
            if (h < 1 or h > @as(i64, @intCast(s.grants.items.len))) return hostError(s.gpa, ref, .invalid_value);
            slot.* = .{ .name = k.ptr, .name_len = k.len, .grant = s.grants.items[@intCast(h - 1)] };
        }
    }
    var limits_slot: talk.Limits = undefined;
    const limits = limitsOf(ld.limits, &limits_slot) catch {
        entry.group.group.refuseWorkerWithCode(.{ .load = .{ .name = name, .source = source } }, "invalid value");
        return hostError(s.gpa, ref, .invalid_value);
    };
    // talk_load checks the owner before the bindings; a placeholder owner
    // can't reach it.
    if (foreign_owner or (foreign and !(if (owner) |ow| ow.disposed or ow.owner_of != null else false))) {
        entry.group.group.refuseWorkerWithCode(.{ .load = .{ .name = name, .source = source } }, "wrong group");
        return hostError(s.gpa, ref, .wrong_group);
    }
    // Trace lines from earlier work are not this load's.
    entry.group.flush();
    freeTrace(s.gpa, takeTrace(entry));
    var script: ?*talk.Script = null;
    const options: talk.LoadOptions = .{
        .name = name.ptr,
        .name_len = name.len,
        .source = source.ptr,
        .source_len = source.len,
        .grants = if (load_grants.len == 0) null else load_grants.ptr,
        .grants_len = load_grants.len,
        .grants_as_used = ld.grantsAsUsed orelse false,
        .forbid_suspension = ld.forbidSuspension orelse false,
        .owner = owner,
        .objects = if (bound == 0) null else load_objects.ptr,
        .objects_len = bound,
        .limits = limits,
    };
    const code = Direct.load(entry.group, &options, &script);
    entry.group.flush();
    if (code == .load_refused) {
        if (s.crossing_trace) return entryLoadError(s, ref, entry);
        const lines = takeTrace(entry);
        defer freeTrace(s.gpa, lines);
        return loadError(s.gpa, ref, lines, &entry.group.group);
    }
    if (code != .ok) {
        if (!s.crossing_trace) freeTrace(s.gpa, takeTrace(entry));
        return hostError(s.gpa, ref, code);
    }
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw("\"script\":") catch {};
    o.text(name) catch {};
    return finishOk(s, &o, entry);
}

/// How a queued message asks: `deliver`, `request`, `decide` or `broadcast`.
const Asking = enum { deliver, request, decide, broadcast };

/// Who a queued input addresses: every Script, one Script or a Host Object.
pub const Target = union(enum) { all, script: *talk.Script, object: *objects.Object };

/// A message's `limits`: none, a representable override, or the sentinel
/// for one the binding can't represent, refused with the fields it read.
pub const Override = union(enum) { none, given: talk.LimitOverride, refused: ?machine.RefusedOverride };

/// An admitted input's owned id, or why it was refused.
pub const Admitted = union(enum) { id: talk.Buffer, code: talk.HostErrorCode };

fn overrideOfJson(j: ?Json) Override {
    var slot: talk.LimitOverride = undefined;
    const o = overrideOf(j, &slot) catch {
        // Any non-map override, such as `[]`, is a sentinel for one the
        // adapter can't represent; it is written as the empty override.
        var refused: machine.RefusedOverride = .{};
        if (j) |raw| if (raw == .object) {
            inline for (machine.override_fields) |f| {
                if (raw.object.get(f.ts)) |x| @field(refused, f.field) = asInt(x);
            }
        };
        return .{ .refused = refused };
    };
    return if (o) |x| .{ .given = x.* } else .none;
}

fn queuedReply(s: *Session, msg: Json, ref: i64, how: Asking) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    // A Broadcast, or a Broadcast Decision, has no `to`; otherwise `to`
    // names a Script or a Host Object, never both.
    const to_all = how == .broadcast or (how == .decide and (asBool(field(msg, "broadcast")) orelse false));
    var target: Target = .all;
    if (to_all) {
        if (field(msg, "to") != null) return hostError(s.gpa, ref, .invalid_value);
    } else {
        const to = field(msg, "to") orelse return hostError(s.gpa, ref, .invalid_value);
        if (field(to, "script")) |j| {
            if (field(to, "object") != null) return hostError(s.gpa, ref, .invalid_value);
            const script_name = asText(j) orelse return hostError(s.gpa, ref, .invalid_value);
            target = .{ .script = Direct.groupScript(entry.group, script_name.ptr, script_name.len) orelse return hostError(s.gpa, ref, .invalid_value) };
        } else {
            target = .{ .object = objectOf(entry, field(to, "object") orelse return hostError(s.gpa, ref, .invalid_value)) orelse return hostError(s.gpa, ref, .invalid_value) };
        }
    }
    const message = field(msg, "message") orelse return hostError(s.gpa, ref, .invalid_value);
    const mname = asText(field(message, "name")) orelse return hostError(s.gpa, ref, .invalid_value);
    var args: []*Value = &.{};
    defer {
        for (args) |v| v.release();
        s.gpa.free(args);
    }
    if (field(message, "args")) |given| {
        if (given != .array) return hostError(s.gpa, ref, .invalid_value);
        args = s.gpa.alloc(*Value, given.array.items.len) catch return hostError(s.gpa, ref, .out_of_memory);
        var made: usize = 0;
        for (given.array.items, args) |item, *slot| {
            slot.* = decodeValue(s.gpa, item, entry) catch |e| {
                for (args[0..made]) |v| v.release();
                s.gpa.free(args);
                args = &.{};
                return hostError(s.gpa, ref, decodeError(e));
            };
            made += 1;
        }
    }
    var id = switch (admit(entry, .{ .how = .{ .queued = how }, .target = target, .name = mname, .args = args, .limits = overrideOfJson(field(message, "limits")) })) {
        .id => |id| id,
        .code => |code| return hostError(s.gpa, ref, code),
    };
    defer Direct.ownedBytesRelease(&id);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw(if (to_all) "\"broadcast\":" else "\"delivery\":") catch {};
    o.text(if (id.data) |d| d[0..id.len] else "") catch {};
    return finishOk(s, &o, entry);
}

/// An input that admits work, decoded from either layout: a queued
/// Delivery, Broadcast or Decision, or a Function Value call.
pub const Admission = struct {
    how: union(enum) { queued: Asking, call: *Value },
    target: Target = .all,
    name: []const u8 = "",
    args: []*Value,
    limits: Override,
};

pub fn admit(entry: *GroupEntry, a: Admission) Admitted {
    return switch (a.how) {
        .queued => |how| admitQueued(entry, how, a.target, a.name, a.args, a.limits),
        .call => |f| admitCall(entry, f, a.args, a.limits),
    };
}

/// Admits a Delivery, Request, Decision or Broadcast with the ordinary
/// checks and records, whichever frame carried it.
fn admitQueued(entry: *GroupEntry, how: Asking, target: Target, mname: []const u8, args: []*Value, limits: Override) Admitted {
    var override_slot: talk.LimitOverride = undefined;
    const override: ?*talk.LimitOverride = switch (limits) {
        .none => null,
        .given => |o| blk: {
            override_slot = o;
            break :blk &override_slot;
        },
        .refused => |refused| {
            if (target == .all) {
                entry.group.group.refuseBroadcast(mname, args, how == .decide, refused, "invalid value");
            } else if (how != .broadcast) {
                const d: machine.Delivery = .{ .id = 0, .message = mname, .args = args, .request = how == .request, .decision = how == .decide, .target = if (target == .object) target.object else null };
                entry.group.group.refuseOverride(if (target == .script) target.script.name else "", d, refused, "invalid value");
            }
            return .{ .code = .invalid_value };
        },
    };
    const m: talk.Message = .{ .name = mname.ptr, .name_len = mname.len, .args = if (args.len == 0) null else args.ptr, .args_len = args.len, .limits = override };
    var id: talk.Buffer = .{};
    // Pending Requests and Decisions belong to the Group, which reports
    // how they end; the handles aren't needed here.
    var pending: ?*talk.Pending = null;
    var deciding: ?*talk.Deciding = null;
    const code = switch (how) {
        .deliver => switch (target) {
            .script => |sc| Direct.scriptDeliver(sc, &m, &id),
            .object => |o| Direct.deliver(entry.group, o, &m, &id),
            .all => unreachable,
        },
        .request => switch (target) {
            .script => |sc| Direct.scriptRequest(sc, &m, &id, &pending),
            .object => |o| Direct.request(entry.group, o, &m, &id, &pending),
            .all => unreachable,
        },
        .decide => switch (target) {
            .all => Direct.decideBroadcast(entry.group, &m, &id, &deciding),
            .script => |sc| Direct.scriptDecide(sc, &m, &id, &deciding),
            .object => |o| Direct.decide(entry.group, o, &m, &id, &deciding),
        },
        .broadcast => Direct.broadcast(entry.group, &m, &id),
    };
    if (code != .ok) return .{ .code = code };
    // Nothing reads a Request's result through its handle here.
    Direct.pendingRelease(pending);
    return .{ .id = id };
}

fn pumpReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    endBinary(s);
    const now_text = asText(field(msg, "now")) orelse return hostError(s.gpa, ref, .invalid_value);
    const now = model.dates.parseInstant(now_text) catch return hostError(s.gpa, ref, .invalid_value);
    model.dates.validateInstant(now) catch return hostError(s.gpa, ref, .invalid_value);
    const slice = if (field(msg, "fuelSlice")) |x| asU64(x) orelse return hostError(s.gpa, ref, .invalid_value) else 0;
    const cap = if (field(msg, "fuelCap")) |x| asU64(x) orelse return hostError(s.gpa, ref, .invalid_value) else 0;
    return runPump(s, ref, entry, .start, now, slice, cap);
}

/// Settles a suspending call the Host started (`answer` / `fail`).
fn requestChargeReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const call = asText(field(msg, "call")) orelse return hostError(s.gpa, ref, .invalid_value);
    // A non-whole amount uses an invalid sentinel, preserving enqueue validation/Trace.
    const fuel = asInt(field(msg, "fuel")) orelse -1;
    var request: ?*caps.ChargeRequest = null;
    const code = Direct.requestCharge(entry.group, call.ptr, call.len, fuel, &request);
    if (code != .ok) {
        entry.group.flush();
        return hostError(s.gpa, ref, code);
    }
    const q = request.?;
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw("\"request\":") catch return oomReply();
    o.text(q.id) catch return oomReply();
    return finishOk(s, &o, entry);
}

fn settleReply(s: *Session, msg: Json, ref: i64, is_fail: bool) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const call_id = asText(field(msg, "call")) orelse return hostError(s.gpa, ref, .invalid_value);
    // A released call's answer is queued by id and ignored at drain, as a
    // retained one's is (#1322).
    var late: caps.Call = undefined;
    const c = entry.group.group.callById(call_id) orelse blk: {
        if (!entry.group.group.issued(call_id)) return hostError(s.gpa, ref, .unknown_call);
        late = .{ .id = call_id, .script = "", .grant = "", .binding = null, .now = .{ .seconds = 0, .micros = 0 }, .left = null, .group = &entry.group.group, .gpa = entry.group.group.gpa };
        break :blk &late;
    };
    var ack = batch_wire.Completion.init(s, entry, ref) catch return oomReply();
    defer ack.deinit();
    const code = if (is_fail) blk: {
        const e = field(msg, "error") orelse break :blk Direct.callFail(c, null);
        const ecode = asText(field(e, "code")) orelse return hostError(s.gpa, ref, .invalid_value);
        const emessage = asText(field(e, "message"));
        var data: ?*Value = null;
        if (field(e, "data")) |d| if (d != .null) {
            data = decodeValue(s.gpa, d, entry) catch |err| return hostError(s.gpa, ref, decodeError(err));
        };
        defer if (data) |d| d.release();
        const failure: talk.ScriptError = .{ .code = ecode.ptr, .code_len = ecode.len, .message = if (emessage) |m| m.ptr else null, .message_len = if (emessage) |m| m.len else 0, .data = data };
        break :blk Direct.callFail(c, &failure);
    } else blk: {
        const vj = field(msg, "value") orelse return hostError(s.gpa, ref, .invalid_value);
        const v = decodeValue(s.gpa, vj, entry) catch |e| return hostError(s.gpa, ref, decodeError(e));
        defer v.release();
        const fuel = if (field(msg, "fuel")) |f| asInt(f) orelse return hostError(s.gpa, ref, .invalid_value) else 0;
        if (fuel < 0 or fuel > 9_007_199_254_740_991) return hostError(s.gpa, ref, .invalid_value);
        break :blk Direct.callAnswerWithCost(c, v, fuel);
    };
    if (code != .ok) return hostError(s.gpa, ref, code);
    if (ack.take()) |reply| return reply;
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    return finishOk(s, &o, entry);
}

fn saveReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    var buf: talk.Buffer = .{};
    const code = Direct.save(entry.group, &buf);
    if (code != .ok) return hostError(s.gpa, ref, code);
    defer Direct.ownedBytesRelease(&buf);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw("\"save\":") catch {};
    o.bytesTag(s.gpa, if (buf.data) |d| d[0..buf.len] else "") catch return oomReply();
    return finishOk(s, &o, entry);
}

fn fingerprintReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    var print: [32]u8 = undefined;
    const code = Direct.fingerprint(entry.group, &print);
    if (code != .ok) return hostError(s.gpa, ref, code);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw("\"fingerprint\":") catch {};
    o.bytesTag(s.gpa, &print) catch return oomReply();
    return finishOk(s, &o, entry);
}

fn stateFingerprintReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    var print: [32]u8 = undefined;
    const code = Direct.groupStateFingerprint(entry.group, &print);
    if (code != .ok) return hostError(s.gpa, ref, code);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw("\"stateFingerprint\":") catch {};
    o.bytesTag(s.gpa, &print) catch return oomReply();
    return finishOk(s, &o, entry);
}

/// A save's State Fingerprint, Core-wide: it names no Group.
fn saveStateFingerprintReply(s: *Session, msg: Json, ref: i64) []u8 {
    const text = asText(field(field(msg, "save") orelse return hostError(s.gpa, ref, .invalid_value), "$bytes")) orelse return hostError(s.gpa, ref, .invalid_value);
    const codec = std.base64.standard.Decoder;
    const save = s.gpa.alloc(u8, codec.calcSizeForSlice(text) catch return hostError(s.gpa, ref, .invalid_value)) catch return oomReply();
    defer s.gpa.free(save);
    codec.decode(save, text) catch return hostError(s.gpa, ref, .invalid_value);
    var print: [32]u8 = undefined;
    const code = Direct.coreStateFingerprint(s.core, save.ptr, save.len, &print);
    if (code != .ok) return hostError(s.gpa, ref, code);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw("\"stateFingerprint\":") catch {};
    o.bytesTag(s.gpa, &print) catch return oomReply();
    return finishOk(s, &o, null);
}

/// Allocates, populates, and registers a `PropContext` on `s`, unwinding on OOM.
fn newPropContext(s: *Session, kind: []const u8, prop: []const u8) Allocator.Error!*PropContext {
    const pc = try s.gpa.create(PropContext);
    errdefer s.gpa.destroy(pc);
    const owned_kind = try s.gpa.dupe(u8, kind);
    errdefer s.gpa.free(owned_kind);
    const owned_prop = try s.gpa.dupe(u8, prop);
    errdefer s.gpa.free(owned_prop);
    pc.* = .{ .session = s, .kind = owned_kind, .prop = owned_prop };
    try s.prop_contexts.append(s.gpa, pc);
    return pc;
}

pub fn defineObjectKindReply(s: *Session, msg: Json, ref: i64) []u8 {
    const a = s.core.gpa;
    const name = asText(field(msg, "name")) orelse return hostError(s.gpa, ref, .invalid_value);
    if (name.len == 0) return hostError(s.gpa, ref, .invalid_value);
    if (s.core.findKind(name) != null) return hostError(s.gpa, ref, .name_reused);
    const props_j = field(msg, "props") orelse return hostError(s.gpa, ref, .invalid_value);
    if (props_j != .array) return hostError(s.gpa, ref, .invalid_value);

    var installed = false;
    const props = a.alloc(objects.Prop, props_j.array.items.len) catch return hostError(s.gpa, ref, .out_of_memory);
    var props_made: usize = 0;
    defer if (!installed) {
        for (props[0..props_made]) |p| p.deinit(a);
        a.free(props);
    };
    for (props_j.array.items, props) |item, *slot| {
        const pname = asText(field(item, "name")) orelse return hostError(s.gpa, ref, .invalid_value);
        const shape = caps.Shape.fromJson(a, field(item, "shape") orelse return hostError(s.gpa, ref, .invalid_value)) catch |e| {
            return hostError(s.gpa, ref, if (e == error.OutOfMemory) .out_of_memory else .invalid_value);
        };
        const get_cost = costOf(field(item, "getCost")) catch {
            shape.release();
            return hostError(s.gpa, ref, .invalid_value);
        };
        const set_cost = costOf(field(item, "setCost")) catch {
            shape.release();
            return hostError(s.gpa, ref, .invalid_value);
        };
        const owned_pname = a.dupe(u8, pname) catch {
            shape.release();
            return hostError(s.gpa, ref, .out_of_memory);
        };
        const pc = newPropContext(s, name, pname) catch {
            a.free(owned_pname);
            shape.release();
            return hostError(s.gpa, ref, .out_of_memory);
        };
        slot.* = .{
            .name = owned_pname,
            .shape = shape,
            .get = .{ .call = propGet, .context = pc },
            .set = if (asBool(field(item, "readOnly")) orelse false) null else .{ .call = propSet, .context = pc },
            .get_cost = get_cost,
            .set_cost = set_cost,
        };
        props_made += 1;
    }

    var parents: [][]const u8 = &.{};
    var parents_made: usize = 0;
    defer if (!installed) {
        for (parents[0..parents_made]) |p| a.free(p);
        a.free(parents);
    };
    if (field(msg, "parentKinds")) |given| {
        if (given != .array) return hostError(s.gpa, ref, .invalid_value);
        parents = a.alloc([]const u8, given.array.items.len) catch return hostError(s.gpa, ref, .out_of_memory);
        for (given.array.items, parents) |item, *slot| {
            const t = asText(item) orelse return hostError(s.gpa, ref, .invalid_value);
            slot.* = a.dupe(u8, t) catch return hostError(s.gpa, ref, .out_of_memory);
            parents_made += 1;
        }
    }

    // Its Object Collection, only after `object-elements-v1` (#1143).
    var elements: ?objects.Elements = null;
    defer if (!installed) if (elements) |e| e.shape.release();
    if (field(msg, "elements")) |e| if (e != .null) {
        if (!s.object_elements) return protocolError(s.gpa, ref, "an Object Collection needs object-elements-v1");
        if (e != .object) return hostError(s.gpa, ref, .invalid_value);
        const count_cost = costOf(field(e, "countCost") orelse return hostError(s.gpa, ref, .invalid_value)) catch return hostError(s.gpa, ref, .invalid_value);
        const at_cost = costOf(field(e, "atCost") orelse return hostError(s.gpa, ref, .invalid_value)) catch return hostError(s.gpa, ref, .invalid_value);
        const find_cost = costOf(field(e, "findCost") orelse return hostError(s.gpa, ref, .invalid_value)) catch return hostError(s.gpa, ref, .invalid_value);
        const shape = caps.Shape.fromJson(a, field(e, "shape") orelse return hostError(s.gpa, ref, .invalid_value)) catch |err| {
            return hostError(s.gpa, ref, if (err == error.OutOfMemory) .out_of_memory else .invalid_value);
        };
        if (!objects.validElementShape(shape)) {
            shape.release();
            return hostError(s.gpa, ref, .invalid_value);
        }
        const pc = newPropContext(s, name, "elements") catch {
            shape.release();
            return hostError(s.gpa, ref, .out_of_memory);
        };
        elements = .{ .shape = shape, .count = elementCount, .at = elementAt, .find = elementFind, .context = pc, .count_cost = count_cost, .at_cost = at_cost, .find_cost = find_cost };
    };

    var kind: ?*objects.Kind = null;
    const code = s.core.registerObjectKind(name, props, parents, elements, &kind);
    if (code != .ok) return hostError(s.gpa, ref, code);
    installed = true;
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    return finishOk(s, &o, null);
}

fn kindNamed(s: *Session, name: []const u8) ?*objects.Kind {
    return s.core.findKind(name);
}

fn objectReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const kind_name = asText(field(msg, "kind")) orelse return hostError(s.gpa, ref, .invalid_value);
    const id = asText(field(msg, "id")) orelse return hostError(s.gpa, ref, .invalid_value);
    const kind = kindNamed(s, kind_name) orelse return hostError(s.gpa, ref, .invalid_value);
    // An optional parent, set at once (ADR 0152); another Group's or an
    // unknown one is `wrong group`.
    const parent = if (field(msg, "parent")) |j| (if (j == .null) null else objectOf(entry, j) orelse return hostError(s.gpa, ref, .wrong_group)) else null;
    var object: ?*objects.Object = null;
    const code = Direct.groupObjectWithParent(entry.group, kind, id.ptr, id.len, null, parent, &object);
    if (code != .ok) return hostError(s.gpa, ref, code);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    return finishOk(s, &o, entry);
}

/// The Host Object `{"$object":[kind,id]}` names in `entry`'s Group,
/// disposed or not; null if the Group never made it.
pub fn objectOf(entry: *GroupEntry, j: Json) ?*objects.Object {
    const pair = field(j, "$object") orelse return null;
    if (pair != .array or pair.array.items.len != 2) return null;
    const kind = asText(pair.array.items[0]) orelse return null;
    const id = asText(pair.array.items[1]) orelse return null;
    var out: ?*objects.Object = null;
    return if (Direct.objectById(entry.group, kind.ptr, kind.len, id.ptr, id.len, &out)) out else null;
}

/// `set-parent` (a missing or null `parent` ends the chain) and `dispose`.
fn objectInputReply(s: *Session, msg: Json, ref: i64, is_dispose: bool) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const object = objectOf(entry, field(msg, "object") orelse return hostError(s.gpa, ref, .invalid_value)) orelse return hostError(s.gpa, ref, .invalid_value);
    const code = if (is_dispose) Direct.dispose(entry.group, object) else blk: {
        const parent = if (field(msg, "parent")) |j| (if (j == .null) null else objectOf(entry, j) orelse return hostError(s.gpa, ref, .invalid_value)) else null;
        break :blk Direct.setParent(entry.group, object, parent);
    };
    if (code != .ok) return hostError(s.gpa, ref, code);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    return finishOk(s, &o, entry);
}

/// `reload` (`source`, `carry`, optional `keepMailbox`) and `extend`
/// (`source`). A refused source is a load error with its diagnostics.
fn changeCodeReply(s: *Session, msg: Json, ref: i64, is_extend: bool) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const script = scriptOf(entry, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const source = asText(field(msg, "source")) orelse return hostError(s.gpa, ref, .invalid_value);
    var carry: talk.CarryOver = .reset_variables;
    var options: talk.ReloadOptions = .{ .keep_mailbox = false };
    if (!is_extend) {
        carry = carryOf(field(msg, "carry")) orelse return hostError(s.gpa, ref, .invalid_value);
        if (field(msg, "keepMailbox")) |k| options.keep_mailbox = asBool(k) orelse return hostError(s.gpa, ref, .invalid_value);
    }
    // Trace lines from earlier work are not this change's.
    entry.group.flush();
    freeTrace(s.gpa, takeTrace(entry));
    if (!is_extend) {
        if (!std.unicode.utf8ValidateSlice(source)) return hostError(s.gpa, ref, .invalid_value);
        const target = entry.group.group.script(script.name) orelse return hostError(s.gpa, ref, .invalid_value);
        return runWork(s, ref, entry, .{ .reload = .{ .script = target, .source = source, .carry = carry == .carry_variables, .keep_mailbox = options.keep_mailbox } });
    }
    const code = Direct.scriptExtend(script, source.ptr, source.len);
    entry.group.flush();
    if (code == .load_refused) {
        if (s.crossing_trace) return entryLoadError(s, ref, entry);
        const lines = takeTrace(entry);
        defer freeTrace(s.gpa, lines);
        return loadError(s.gpa, ref, lines, &entry.group.group);
    }
    if (code != .ok) {
        if (!s.crossing_trace) freeTrace(s.gpa, takeTrace(entry));
        return hostError(s.gpa, ref, code);
    }
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    return holdForReleases(s, ref, entry, finishOk(s, &o, entry), .plain);
}

/// The compiled Library a `{"$bytes": …}` identity names, Core-wide.
fn libraryOf(s: *Session, j: Json) ?*machine.Library {
    const text = asText(field(j, "$bytes")) orelse return null;
    const codec = std.base64.standard.Decoder;
    if ((codec.calcSizeForSlice(text) catch return null) != 32) return null;
    var identity: [32]u8 = undefined;
    codec.decode(&identity, text) catch return null;
    for (s.core.libraries.items) |l| if (std.mem.eql(u8, &l.identity, &identity)) return l;
    return null;
}

/// `compile-library`: `name`, `version`, `source`, `imports` (identities)
/// and `declarations` (`{grant: {operation: {mode, args}}}`), replying the
/// Library's `identity` and `needs`.
fn compileLibraryReply(s: *Session, msg: Json, ref: i64) []u8 {
    const name = asText(field(msg, "name")) orelse return hostError(s.gpa, ref, .invalid_value);
    const version = asText(field(msg, "version")) orelse "";
    const source = asText(field(msg, "source")) orelse return hostError(s.gpa, ref, .invalid_value);
    var scratch: std.heap.ArenaAllocator = .init(s.gpa);
    defer scratch.deinit();
    const a = scratch.allocator();
    var imports: []*machine.Library = &.{};
    if (field(msg, "imports")) |given| {
        if (given != .array) return hostError(s.gpa, ref, .invalid_value);
        imports = a.alloc(*machine.Library, given.array.items.len) catch return hostError(s.gpa, ref, .out_of_memory);
        for (given.array.items, imports) |item, *slot| slot.* = libraryOf(s, item) orelse return hostError(s.gpa, ref, .invalid_value);
    }
    // Shapes are reference counted; the arena holds the list of them.
    var shapes: std.ArrayList(*caps.Shape) = .empty;
    defer for (shapes.items) |x| x.release();
    var declared: ?[]talk.GrantDecls = null;
    if (field(msg, "declarations")) |given| {
        if (given != .object) return hostError(s.gpa, ref, .invalid_value);
        const grants = a.alloc(talk.GrantDecls, given.object.count()) catch return hostError(s.gpa, ref, .out_of_memory);
        for (given.object.keys(), given.object.values(), grants) |grant, ops_json, *g| {
            if (ops_json != .object) return hostError(s.gpa, ref, .invalid_value);
            const ops = a.alloc(talk.OperationCheck, ops_json.object.count()) catch return hostError(s.gpa, ref, .out_of_memory);
            for (ops_json.object.keys(), ops_json.object.values(), ops) |op, decl, *slot| {
                const mode = modeOf(field(decl, "mode")) catch return hostError(s.gpa, ref, .invalid_value);
                const command = if (field(decl, "command")) |b| asBool(b) orelse return hostError(s.gpa, ref, .invalid_value) else false;
                const args_json = field(decl, "args") orelse Json{ .array = .init(a) };
                if (args_json != .array) return hostError(s.gpa, ref, .invalid_value);
                const args = a.alloc(*const caps.Shape, args_json.array.items.len) catch return hostError(s.gpa, ref, .out_of_memory);
                for (args_json.array.items, args) |item, *arg| {
                    const shape = caps.Shape.fromJson(s.gpa, item) catch |e| return hostError(s.gpa, ref, if (e == error.OutOfMemory) .out_of_memory else .invalid_value);
                    shapes.append(a, shape) catch {
                        shape.release();
                        return hostError(s.gpa, ref, .out_of_memory);
                    };
                    arg.* = shape;
                }
                const labels = labelsOf(a, field(decl, "labels")) catch |e| return hostError(s.gpa, ref, if (e == error.OutOfMemory) .out_of_memory else .invalid_value);
                const label_ptrs = a.alloc(?[*]const u8, labels.len) catch return hostError(s.gpa, ref, .out_of_memory);
                const label_lens = a.alloc(usize, labels.len) catch return hostError(s.gpa, ref, .out_of_memory);
                for (labels, label_ptrs, label_lens) |l, *x, *n| {
                    x.* = l.ptr;
                    n.* = l.len;
                }
                // The Ask Word: absent is `to`, and only "for" may be written,
                // as in `define-capability` (ADR 0185).
                const ask: []const u8 = if (askOf(field(decl, "ask")) catch return hostError(s.gpa, ref, .invalid_value)) "for" else "";
                slot.* = .{ .name = op.ptr, .name_len = op.len, .mode = std.meta.stringToEnum(talk.Mode, @tagName(mode)).?, .args = args.ptr, .args_len = args.len, .command = command, .labels = label_ptrs.ptr, .labels_lens = label_lens.ptr, .labels_len = labels.len, .ask = ask.ptr, .ask_len = ask.len };
            }
            g.* = .{ .name = grant.ptr, .name_len = grant.len, .operations = ops.ptr, .operations_len = ops.len };
        }
        declared = grants;
    }
    const src: talk.LibrarySource = .{ .name = name.ptr, .name_len = name.len, .version = version.ptr, .version_len = version.len, .source = source.ptr, .source_len = source.len };
    var library: ?*machine.Library = null;
    var load_error: ?*talk.LoadError = null;
    defer Direct.loadErrorRelease(load_error);
    const code = Direct.compileLibrary(s.core, &src, imports.ptr, imports.len, if (declared) |d| d.ptr else null, if (declared) |d| d.len else 0, &library, &load_error);
    if (code == .load_refused) if (load_error) |e| return libraryLoadError(s.gpa, ref, e);
    if (code != .ok) return hostError(s.gpa, ref, code);
    const l = library.?;
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw("\"identity\":") catch {};
    o.bytesTag(s.gpa, &l.identity) catch return oomReply();
    o.raw(",\"needs\":[") catch {};
    for (l.operations, 0..) |r, i| {
        if (i > 0) o.raw(",") catch {};
        o.raw("{\"capability\":") catch {};
        o.text(r.capability[0..r.capability_len]) catch {};
        o.raw(",\"operation\":") catch {};
        o.text(r.operation[0..r.operation_len]) catch {};
        o.raw("}") catch {};
    }
    o.raw("]") catch {};
    return finishOk(s, &o, null);
}

/// `add-library` (`identity`) and `replace-library` (`identity`, `carry`,
/// optional `keepMailbox`), the latter replying with `reports`.
fn libraryInputReply(s: *Session, msg: Json, ref: i64, is_replace: bool) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const library = libraryOf(s, field(msg, "identity") orelse return hostError(s.gpa, ref, .invalid_value)) orelse return hostError(s.gpa, ref, .invalid_value);
    if (!is_replace) {
        const code = Direct.addLibrary(entry.group, library);
        if (code != .ok) return hostError(s.gpa, ref, code);
        var o = Out.init(s.gpa);
        defer o.deinit();
        beginOk(&o, ref) catch return oomReply();
        return holdForReleases(s, ref, entry, finishOk(s, &o, entry), .plain);
    }
    const carry = carryOf(field(msg, "carry")) orelse return hostError(s.gpa, ref, .invalid_value);
    const keep_mailbox = if (field(msg, "keepMailbox")) |k| asBool(k) orelse return hostError(s.gpa, ref, .invalid_value) else false;
    entry.group.flush();
    freeTrace(s.gpa, takeTrace(entry));
    return runWork(s, ref, entry, .{ .replace = .{ .library = library, .carry = carry == .carry_variables, .keep_mailbox = keep_mailbox } });
}

/// A Reload or library replacement to start, or one paused to go on with.
const Work = union(enum) {
    causal: []const []const u8,
    reload: struct { script: *machine.Script, source: []const u8, carry: bool, keep_mailbox: bool },
    replace: struct { library: *machine.Library, carry: bool, keep_mailbox: bool },
    resume_work,
    resume_crossing,
};

/// Runs a Reload or library replacement, or goes on with a paused one,
/// where a lifecycle crossing as it ends the old code's Runs may pause
/// for a need; its reply is that need, or the outcome.
fn runWork(s: *Session, ref: i64, entry: *GroupEntry, work: Work) []u8 {
    defer s.x.stop(s.gpa);
    if (entry.group.memory.refused) return workError(s, ref, entry, .out_of_memory);
    const mg = &entry.group.group;
    const c = s.core;
    s.x.start(entry, .work);
    const outcome: machine.Group.Resumed = switch (work) {
        .causal => |ids| .{ .causal = mg.cancelCausalWork(ids) catch |err| return workError(s, ref, entry, talk.status(err)) },
        .reload => |x| .{ .reload = mg.reload(x.script, x.source, x.carry, x.keep_mailbox) catch |e| return workError(s, ref, entry, talk.status(e)) },
        .replace => |x| blk: {
            // Room for every Library it could recompile, which the Core
            // owns once the Group uses them.
            c.libraries.ensureUnusedCapacity(c.gpa, mg.libraries.items.len) catch return workError(s, ref, entry, .out_of_memory);
            break :blk .{ .replace = mg.replaceLibrary(x.library, x.carry, x.keep_mailbox, c.gpa) catch |e| return workError(s, ref, entry, talk.status(e)) };
        },
        .resume_work => mg.resumeWork() catch |e| return workError(s, ref, entry, talk.status(e)),
        .resume_crossing => mg.resumeWorkAnswering() catch |e| return workError(s, ref, entry, talk.status(e)),
    };
    entry.group.flush();
    const paused = switch (outcome) {
        .causal => |r| r == .paused,
        .reload => |r| r == .paused,
        .replace => |r| r == .paused,
    };
    if (paused) return pausedReply(s, ref);
    switch (outcome) {
        .causal => {},
        .reload => |r| switch (r) {
            .reloaded => {},
            .refused => return workRefused(s, ref, entry),
            .state_too_large => return workError(s, ref, entry, .state_too_large),
            .stopped => return workError(s, ref, entry, .effect_state_unknown),
            .paused => unreachable,
        },
        .replace => |r| switch (r) {
            .replaced => |made| {
                defer mg.gpa.free(made);
                c.libraries.ensureUnusedCapacity(c.gpa, made.len) catch return workError(s, ref, entry, .out_of_memory);
                c.libraries.appendSliceAssumeCapacity(made);
            },
            .refused => return workRefused(s, ref, entry),
            .unknown_library => return workError(s, ref, entry, .invalid_value),
            .state_too_large => return workError(s, ref, entry, .state_too_large),
            .stopped => return workError(s, ref, entry, .effect_state_unknown),
            .paused => unreachable,
        },
    }
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    mg.accountingTail();
    var held = mg.reports.take();
    defer held.deinit();
    o.climbed = entry.climb;
    writeHeld(&o, &held) catch return oomReply();
    if (outcome == .causal) {
        if (mg.nextInstant()) |at| {
            o.raw(",\"nextDeadline\":") catch return oomReply();
            o.instant(s.gpa, at) catch return oomReply();
        }
        if (outcome.causal == .ready) o.raw(",\"ready\":true") catch return oomReply();
    }
    return holdForReleases(s, ref, entry, finishOk(s, &o, entry), .ok);
}

fn workRefused(s: *Session, ref: i64, entry: *GroupEntry) []u8 {
    // As a refused Load: the error reply publishes its diagnostic records.
    if (s.crossing_trace) return holdForReleases(s, ref, entry, entryLoadError(s, ref, entry), .outer);
    const lines = takeTrace(entry);
    defer freeTrace(s.gpa, lines);
    return holdForReleases(s, ref, entry, loadError(s.gpa, ref, lines, &entry.group.group), .outer);
}

fn workError(s: *Session, ref: i64, entry: *GroupEntry, code: talk.HostErrorCode) []u8 {
    // The error reply publishes its refusal records to an opted-in Host.
    entry.group.flush();
    if (!s.crossing_trace) freeTrace(s.gpa, takeTrace(entry));
    return holdForReleases(s, ref, entry, hostError(s.gpa, ref, code), .outer);
}

/// The paused Reload or library replacement goes on, or else the paused
/// Pump.
fn goOn(s: *Session, ref: i64, r: Exchange.Resume) []u8 {
    return switch (r.worker) {
        .work => runWork(s, ref, r.entry, if (r.answering) .resume_crossing else .resume_work),
        .pump => runPump(s, ref, r.entry, if (r.answering) .resume_crossing else .resume_pump, .{ .seconds = 0, .micros = 0 }, 0, 0),
    };
}

/// `talk.ts`'s CarryOver text.
fn carryOf(j: ?Json) ?talk.CarryOver {
    const given = asText(j) orelse return null;
    if (std.mem.eql(u8, given, "carry variables")) return .carry_variables;
    if (std.mem.eql(u8, given, "reset variables")) return .reset_variables;
    return null;
}

/// Reads the input queue without a vars snapshot, Trace or execution.
fn queuedInputsReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw(if (entry.group.group.inputs.items.len > 0) "\"queued\":true" else "\"queued\":false") catch return oomReply();
    return finishOk(s, &o, null);
}

/// Close the reply without touching buffered Trace or pending notifications.
/// Keep every allocation fallible until the complete result is available.
fn liveRunsReply(s: *Session, msg: Json, ref: i64) ![]u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    var list: ?*talk.LiveRunList = null;
    const code = Direct.liveRuns(entry.group, &list);
    if (code == .out_of_memory) return error.OutOfMemory;
    if (code != .ok) return hostError(s.gpa, ref, code);
    defer Direct.liveRunListRelease(list);
    var o = Out.init(s.gpa);
    defer o.deinit();
    try beginOk(&o, ref);
    try writeViewFields(&o, s.gpa, "live-run-list", Inspected.LiveRunList{ .of = list.? });
    try o.raw("}}");
    return o.finish();
}

/// `inspect`: every Script's variables, live Runs and mailbox, as
/// `talk.ts`'s Inspection.
fn inspectReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    var inspection: ?*talk.Inspection = null;
    const code = Direct.inspect(entry.group, &inspection);
    if (code != .ok) return hostError(s.gpa, ref, code);
    defer Direct.inspectionRelease(inspection);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    writeInspection(&o, s.gpa, inspection.?) catch |e| return hostError(s.gpa, ref, if (e == error.OutOfMemory) .out_of_memory else .invalid_value);
    return finishOk(s, &o, entry);
}

/// `inspect`'s `ok` fields for a Group the guest holds itself, as
/// `session-v1`'s `session-inspect` gives them, each Function Value's token
/// empty. Inspecting adds the Group's snapshot to its Trace, as `inspect`
/// does.
pub fn inspectionFields(gpa: Allocator, group: *talk.Group) (Allocator.Error || error{ NotEncodable, Refused })![]u8 {
    var inspection: ?*talk.Inspection = null;
    if (Direct.inspect(group, &inspection) != .ok) return error.Refused;
    defer Direct.inspectionRelease(inspection);
    tokenless = true;
    defer tokenless = false;
    var o = Out.init(gpa);
    defer o.deinit();
    try writeInspection(&o, gpa, inspection.?);
    return o.finish();
}

pub fn writeInspection(o: *Out, gpa: Allocator, i: *const talk.Inspection) (Allocator.Error || error{NotEncodable})!void {
    try writeViewFields(o, gpa, "inspection", Inspected.Getters("inspection"){ .of = i });
}

/// The talk.zig Inspection, read as the catalogue's views (ADR 0183): one
/// getter per view field, named as the field, each a one-line mapping from
/// the C view `of`. A getter returns an optional for an optional field,
/// null when the reply omits it.
const Inspected = struct {
    const LiveRunList = struct {
        of: *const talk.LiveRunList,
        fn runs(v: @This()) []const talk.LiveRun {
            return v.of.runs[0..v.of.runs_len];
        }
    };
    const LiveRun = struct {
        of: *const talk.LiveRun,
        fn id(v: @This()) []const u8 {
            return v.of.id[0..v.of.id_len];
        }
        fn script(v: @This()) []const u8 {
            return v.of.script[0..v.of.script_len];
        }
        fn status(v: @This()) []const u8 {
            return @tagName(v.of.status);
        }
        fn target(v: @This()) ?[2]talk.Id {
            const t = v.of.target orelse return null;
            return .{ .{ .data = t.kind, .len = t.kind_len }, .{ .data = t.id, .len = t.id_len } };
        }
    };
    const Inspection = struct {
        of: *const talk.Inspection,
        fn heldTargets(v: @This()) ?[]const talk.ObjectRef {
            return if (v.of.held_targets_len == 0) null else v.of.held_targets[0..v.of.held_targets_len];
        }
        fn scripts(v: @This()) []const talk.ScriptView {
            return v.of.scripts[0..v.of.scripts_len];
        }
    };
    const Script = struct {
        of: *const talk.ScriptView,
        fn name(v: @This()) []const u8 {
            return v.of.name[0..v.of.name_len];
        }
        fn disabledGrants(v: @This()) ?[]const talk.Id {
            return if (v.of.disabled_grants_len == 0) null else v.of.disabled_grants[0..v.of.disabled_grants_len];
        }
        fn forbidSuspension(v: @This()) ?bool {
            return if (v.of.forbid_suspension) true else null;
        }
        fn vars(v: @This()) []const talk.Pair {
            return v.of.vars[0..v.of.vars_len];
        }
        fn runs(v: @This()) []const talk.RunView {
            return v.of.runs[0..v.of.runs_len];
        }
        fn mailbox(v: @This()) []const talk.MessageView {
            return v.of.mailbox[0..v.of.mailbox_len];
        }
    };
    const Run = struct {
        of: *const talk.RunView,
        fn suspended(v: @This()) bool {
            return v.of.status == .suspended;
        }
        fn id(v: @This()) []const u8 {
            return v.of.id[0..v.of.id_len];
        }
        fn status(v: @This()) []const u8 {
            return @tagName(v.of.status);
        }
        fn handler(v: @This()) []const u8 {
            return v.of.handler[0..v.of.handler_len];
        }
        fn wait(v: @This()) ?[]const u8 {
            return if (v.suspended()) v.of.wait[0..v.of.wait_len] else null;
        }
        fn until(v: @This()) ?model.dates.Instant {
            return if (v.suspended() and v.of.has_until) .{ .seconds = v.of.until_seconds, .micros = v.of.until_micros } else null;
        }
        // Absent when the Run waits on nothing, as in a timed `wait`.
        fn calls(v: @This()) ?[]const talk.Id {
            return if (v.suspended() and v.of.calls_len > 0) v.of.calls[0..v.of.calls_len] else null;
        }
    };
    // `talk.Message.limits` is not in the view: a mailbox entry shows its
    // name and arguments only.
    const Message = struct {
        of: *const talk.MessageView,
        fn delivery(v: @This()) ?[]const u8 {
            return if (v.of.delivery_len == 0) null else v.of.delivery[0..v.of.delivery_len];
        }
        fn from(v: @This()) ?[]const u8 {
            return if (v.of.from_len == 0) null else v.of.from[0..v.of.from_len];
        }
        fn message(v: @This()) *const talk.Message {
            return &v.of.message;
        }
    };

    /// The getters of the view `name`, over one of its C items.
    fn Getters(comptime name: []const u8) type {
        const by_view = .{ .{ "live-run-list", LiveRunList }, .{ "live-run", LiveRun }, .{ "inspection", Inspection }, .{ "inspected-script", Script }, .{ "inspected-run", Run }, .{ "inspected-message", Message } };
        inline for (by_view) |pair| if (comptime std.mem.eql(u8, pair[0], name)) return pair[1];
        @compileError("no getters for the view " ++ name);
    }
};

fn viewNamed(comptime name: []const u8) envelope.View {
    for (envelope.views) |v| if (std.mem.eql(u8, v.name, name)) return v;
    @compileError("no view " ++ name ++ " in the catalogue");
}

/// Writes each field of the catalogue's view `name` that `src` gives, in
/// catalogue order, comma-led after the first: required ones always, an
/// optional one when its getter gives a value.
fn writeViewFields(o: *Out, gpa: Allocator, comptime name: []const u8, src: anytype) (Allocator.Error || error{NotEncodable})!void {
    const Src = @TypeOf(src);
    var first = true;
    inline for (comptime viewNamed(name).fields) |f| {
        const got = @field(Src, f.name)(src);
        const optional = @typeInfo(@TypeOf(got)) == .optional;
        if (optional == f.required) @compileError("the getter of " ++ name ++ "." ++ f.name ++ " must return an optional exactly when the field is");
        if (if (optional) got else @as(?@TypeOf(got), got)) |value| {
            if (!first) try o.raw(",");
            first = false;
            try o.key(f.name);
            try writeViewItem(o, gpa, f, value);
        }
    }
}

fn writeViewItem(o: *Out, gpa: Allocator, comptime f: envelope.Field, value: anytype) (Allocator.Error || error{NotEncodable})!void {
    switch (f.kind) {
        .text => try o.text(value),
        .bool => try o.raw(if (value) "true" else "false"),
        .instant => try o.instant(gpa, value),
        .texts => {
            try o.raw("[");
            for (value, 0..) |t, k| {
                if (k > 0) try o.raw(",");
                try o.text(t.data[0..t.len]);
            }
            try o.raw("]");
        },
        .pairs => {
            try o.raw("[");
            for (value, 0..) |pair, k| {
                if (k > 0) try o.raw(",[") else try o.raw("[");
                if (@TypeOf(pair) == talk.ObjectRef) {
                    try o.text(pair.kind[0..pair.kind_len]);
                    try o.raw(",");
                    try o.text(pair.id[0..pair.id_len]);
                } else {
                    try o.text(pair.key.?[0..pair.key_len]);
                    try o.raw(",");
                    try o.value(pair.value);
                }
                try o.raw("]");
            }
            try o.raw("]");
        },
        .message => {
            try o.raw("{\"name\":");
            try o.text(value.name.?[0..value.name_len]);
            try o.raw(",\"args\":[");
            const args: []const *Value = if (value.args_len == 0) &.{} else value.args.?[0..value.args_len];
            for (args, 0..) |v, k| {
                if (k > 0) try o.raw(",");
                try o.value(v);
            }
            try o.raw("]}");
        },
        .views => {
            const G = Inspected.Getters(f.view.?);
            try o.raw("[");
            for (value, 0..) |*item, k| {
                if (k > 0) try o.raw(",");
                try o.raw("{");
                try writeViewFields(o, gpa, f.view.?, G{ .of = item });
                try o.raw("}");
            }
            try o.raw("]");
        },
        else => @compileError("no Inspect writer for the kind " ++ @tagName(f.kind)),
    }
}

/// `grants`: each name the Script keeps, with its kept Operations, as the
/// reply's fields.
fn grantsReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const script = scriptOf(entry, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    var views: [*]const talk.ScriptGrant = undefined;
    const n = Direct.scriptGrants(script, &views);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    for (views[0..n], 0..) |g, k| {
        if (k > 0) o.raw(",") catch {};
        o.text(g.name[0..g.name_len]) catch {};
        o.raw(":[") catch {};
        for (g.operations[0..g.operations_len], 0..) |op, m| {
            if (m > 0) o.raw(",") catch {};
            o.text(op.data[0..op.len]) catch {};
        }
        o.raw("]") catch {};
    }
    return finishOk(s, &o, entry);
}

/// The Grants and Host Objects a restore asks the Host for, as the Core
/// asks for them, and, once the Host has answered, the answers.
const Resolving = struct {
    gpa: Allocator,
    grants: std.ArrayList([2][]u8) = .empty,
    objects: std.ArrayList([2][]u8) = .empty,
    answered: bool = false,
    grant_answers: []?*caps.Grant = &.{},
    object_answers: []bool = &.{},
    oom: bool = false,

    fn deinit(r: *Resolving) void {
        for ([_]*std.ArrayList([2][]u8){ &r.grants, &r.objects }) |list| {
            for (list.items) |pair| {
                r.gpa.free(pair[0]);
                r.gpa.free(pair[1]);
            }
            list.deinit(r.gpa);
        }
        r.gpa.free(r.grant_answers);
        r.gpa.free(r.object_answers);
    }

    /// The index of `(a, b)` in `list`, recorded on first sight when the
    /// Host hasn't answered yet.
    fn index(r: *Resolving, list: *std.ArrayList([2][]u8), a: []const u8, b: []const u8) ?usize {
        for (list.items, 0..) |pair, i| if (std.mem.eql(u8, pair[0], a) and std.mem.eql(u8, pair[1], b)) return i;
        if (r.answered) return null;
        const x = r.gpa.dupe(u8, a) catch {
            r.oom = true;
            return null;
        };
        const y = r.gpa.dupe(u8, b) catch {
            r.gpa.free(x);
            r.oom = true;
            return null;
        };
        list.append(r.gpa, .{ x, y }) catch {
            r.gpa.free(x);
            r.gpa.free(y);
            r.oom = true;
            return null;
        };
        return null;
    }

    fn rebind(context: ?*anyopaque, script: [*]const u8, script_len: usize, name: [*]const u8, name_len: usize) callconv(.c) ?*caps.Grant {
        const r: *Resolving = @ptrCast(@alignCast(context.?));
        const i = r.index(&r.grants, script[0..script_len], name[0..name_len]) orelse return null;
        return r.grant_answers[i];
    }

    fn resolve(context: ?*anyopaque, kind: [*]const u8, kind_len: usize, id: [*]const u8, id_len: usize, native: *?*anyopaque) callconv(.c) bool {
        const r: *Resolving = @ptrCast(@alignCast(context.?));
        native.* = null;
        const i = r.index(&r.objects, kind[0..kind_len], id[0..id_len]) orelse return false;
        return r.object_answers[i];
    }
};

/// A `restore` whose `resolve` need is open: its frame, read again when
/// the Host answers, and what the Core asked for.
const Restoring = struct {
    ref: i64,
    frame: []u8,
    resolving: Resolving,

    fn deinit(r: *Restoring) void {
        r.resolving.gpa.free(r.frame);
        r.resolving.deinit();
    }
};

/// The fields `restore` reads: the save, the Libraries by identity and the
/// mismatch policy, and whether a Partial Restore keeps changed mailboxes.
const RestoreRequest = struct {
    save: []u8,
    libraries: []*machine.Library,
    mismatch: talk.MismatchPolicy,
    keep_mailbox: bool,

    fn of(s: *Session, msg: Json) ?RestoreRequest {
        const text = asText(field(field(msg, "save") orelse return null, "$bytes")) orelse return null;
        const codec = std.base64.standard.Decoder;
        const save = s.gpa.alloc(u8, codec.calcSizeForSlice(text) catch return null) catch return null;
        codec.decode(save, text) catch {
            s.gpa.free(save);
            return null;
        };
        var libraries: []*machine.Library = &.{};
        if (field(msg, "libraries")) |given| {
            if (given != .array) {
                s.gpa.free(save);
                return null;
            }
            libraries = s.gpa.alloc(*machine.Library, given.array.items.len) catch {
                s.gpa.free(save);
                return null;
            };
            for (given.array.items, libraries) |item, *slot| slot.* = libraryOf(s, item) orelse {
                s.gpa.free(libraries);
                s.gpa.free(save);
                return null;
            };
        }
        const policy = asText(field(msg, "mismatch")) orelse "reject";
        const mismatch: talk.MismatchPolicy = if (std.mem.eql(u8, policy, "reject")) .reject_mismatch else if (std.mem.eql(u8, policy, "variables only")) .variables_only else if (std.mem.eql(u8, policy, "reload changed")) .reload_changed else {
            s.gpa.free(libraries);
            s.gpa.free(save);
            return null;
        };
        const keep_mailbox = if (field(msg, "keepMailbox")) |k| asBool(k) orelse {
            s.gpa.free(libraries);
            s.gpa.free(save);
            return null;
        } else false;
        return .{ .save = save, .libraries = libraries, .mismatch = mismatch, .keep_mailbox = keep_mailbox };
    }

    fn deinit(r: RestoreRequest, gpa: Allocator) void {
        gpa.free(r.save);
        gpa.free(r.libraries);
    }
};

/// `restore`: a first pass records every Grant and Host Object the Core
/// asks for, answering none; the `resolve` need asks the Host for them,
/// and `resolve-result` restores again with its answers. A restore that
/// asks for nothing replies at once.
fn restoreReply(s: *Session, msg: Json, ref: i64, frame: []const u8) []u8 {
    const handle_name = asText(field(msg, "group")) orelse asText(field(msg, "name")) orelse return hostError(s.gpa, ref, .invalid_value);
    if (s.groupNamed(handle_name) != null) return hostError(s.gpa, ref, .name_reused);
    const request = RestoreRequest.of(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    defer request.deinit(s.gpa);
    var resolving: Resolving = .{ .gpa = s.gpa };
    var group: ?*talk.Group = null;
    var result: ?*talk.RestoreResult = null;
    var probe: GroupEntry = .{ .gpa = s.gpa, .name = &.{}, .group = undefined, .traced = asBool(field(msg, "trace")) orelse false };
    defer freeTrace(s.gpa, takeTrace(&probe));
    const options: talk.RestoreOptions = .{ .name = handle_name.ptr, .name_len = handle_name.len, .trace = traceSink, .trace_context = &probe, .libraries = request.libraries.ptr, .libraries_len = request.libraries.len, .grants = Resolving.rebind, .grants_context = &resolving, .resolve = Resolving.resolve, .resolve_context = &resolving, .mismatch = request.mismatch, .keep_mailbox = request.keep_mailbox, .allocator = null, .memory_cap = std.math.maxInt(usize) };
    const code = Direct.restore(s.core, request.save.ptr, request.save.len, &options, &group, &result);
    Direct.restoreResultRelease(result);
    if (group) |g| {
        defer Direct.groupRelease(g);
        if (!s.target_holds) {
            const needs_holds = for (g.group.objects.items) |o| {
                if (o.held) break true;
            } else g.group.hasTargetInputs();
            if (needs_holds) {
                resolving.deinit();
                return protocolError(s.gpa, ref, "target-holds-v1 required");
            }
        }
        if (!s.target_retirement) {
            const needs_retirement = for (g.group.objects.items) |o| {
                if (o.retired) break true;
            } else for (g.group.inputs.items) |x| {
                if (x == .retire_target) break true;
            } else false;
            if (needs_retirement) {
                resolving.deinit();
                return protocolError(s.gpa, ref, "target-retirement-v1 required");
            }
        }
    }
    if (resolving.oom) {
        resolving.deinit();
        return hostError(s.gpa, ref, .out_of_memory);
    }
    if (code != .ok) {
        resolving.deinit();
        return restoreError(s, &probe, ref, code);
    }
    resolving.answered = true;
    if (resolving.grants.items.len == 0 and resolving.objects.items.len == 0) {
        defer resolving.deinit();
        return restoreWith(s, msg, ref, &resolving);
    }
    const kept = s.gpa.dupe(u8, frame) catch {
        resolving.deinit();
        return hostError(s.gpa, ref, .out_of_memory);
    };
    s.restoring = .{ .ref = ref, .frame = kept, .resolving = resolving };
    var o = Out.init(s.gpa);
    defer o.deinit();
    o.raw("{\"ref\":") catch {};
    o.int(ref) catch {};
    o.raw(",\"need\":{\"m\":\"resolve\",\"grants\":[") catch {};
    for (resolving.grants.items, 0..) |pair, i| {
        if (i > 0) o.raw(",") catch {};
        o.raw("[") catch {};
        o.text(pair[0]) catch {};
        o.raw(",") catch {};
        o.text(pair[1]) catch {};
        o.raw("]") catch {};
    }
    o.raw("],\"objects\":[") catch {};
    for (resolving.objects.items, 0..) |pair, i| {
        if (i > 0) o.raw(",") catch {};
        o.raw("[") catch {};
        o.text(pair[0]) catch {};
        o.raw(",") catch {};
        o.text(pair[1]) catch {};
        o.raw("]") catch {};
    }
    o.raw("]}}") catch {};
    return o.finish() catch oomReply();
}

/// `resolve-result`: `grants`, a handle or null for each asked, and
/// `objects`, a boolean for each, in the need's order.
fn resolveResultReply(s: *Session, msg: Json, ref: i64) []u8 {
    var restoring = s.restoring.?;
    s.restoring = null;
    defer restoring.deinit();
    const r = &restoring.resolving;
    const grants = field(msg, "grants") orelse Json{ .null = {} };
    const objects_given = field(msg, "objects") orelse Json{ .null = {} };
    if (grants != .array or grants.array.items.len != r.grants.items.len) return hostError(s.gpa, ref, .invalid_value);
    if (objects_given != .array or objects_given.array.items.len != r.objects.items.len) return hostError(s.gpa, ref, .invalid_value);
    r.grant_answers = s.gpa.alloc(?*caps.Grant, grants.array.items.len) catch return hostError(s.gpa, ref, .out_of_memory);
    for (grants.array.items, r.grant_answers) |g, *slot| {
        if (g == .null) {
            slot.* = null;
            continue;
        }
        const h = asInt(g) orelse return hostError(s.gpa, ref, .invalid_value);
        if (h < 1 or h > @as(i64, @intCast(s.grants.items.len))) return hostError(s.gpa, ref, .invalid_value);
        slot.* = s.grants.items[@intCast(h - 1)];
    }
    r.object_answers = s.gpa.alloc(bool, objects_given.array.items.len) catch return hostError(s.gpa, ref, .out_of_memory);
    for (objects_given.array.items, r.object_answers) |b, *slot| slot.* = asBool(b) orelse return hostError(s.gpa, ref, .invalid_value);
    const parsed = std.json.parseFromSlice(Json, s.gpa, restoring.frame, .{ .parse_numbers = false, .max_value_len = restoring.frame.len }) catch return hostError(s.gpa, ref, .out_of_memory);
    defer parsed.deinit();
    return restoreWith(s, parsed.value, ref, r);
}

// Restore failures have no retained Group for handle() to find. Preserve
// their records here, including failures rejected before a restore record.
fn restoreError(s: *Session, entry: *GroupEntry, ref: i64, code: talk.HostErrorCode) []u8 {
    if (entry.traced and (entry.pending_trace.items.len == 0 or !std.mem.startsWith(u8, entry.pending_trace.items[entry.pending_trace.items.len - 1], "refused "))) {
        const line = std.fmt.allocPrint(s.gpa, "refused code=\"{s}\"", .{talk.hostCodeName(code)}) catch return oomReply();
        entry.pending_trace.append(s.gpa, line) catch {
            s.gpa.free(line);
            return oomReply();
        };
    }
    return withBufferedTrace(s, entry, hostError(s.gpa, ref, code));
}

/// Restores for real, with the Host's answers, and replies with the
/// result.
fn restoreWith(s: *Session, msg: Json, ref: i64, r: *Resolving) []u8 {
    const handle_name = asText(field(msg, "group")) orelse asText(field(msg, "name")).?;
    if (s.groupNamed(handle_name) != null) return hostError(s.gpa, ref, .name_reused);
    const name = asText(field(msg, "name")) orelse handle_name;
    const request = RestoreRequest.of(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    defer request.deinit(s.gpa);
    const entry = s.gpa.create(GroupEntry) catch return hostError(s.gpa, ref, .out_of_memory);
    entry.* = .{ .gpa = s.gpa, .name = s.gpa.dupe(u8, handle_name) catch {
        s.gpa.destroy(entry);
        return hostError(s.gpa, ref, .out_of_memory);
    }, .group = undefined, .traced = asBool(field(msg, "trace")) orelse false, .instance = s.nextInstance(), .climb = s.climb, .gone = s.gone };
    var group: ?*talk.Group = null;
    var result: ?*talk.RestoreResult = null;
    const options: talk.RestoreOptions = .{ .name = name.ptr, .name_len = name.len, .trace = traceSink, .trace_context = entry, .libraries = request.libraries.ptr, .libraries_len = request.libraries.len, .grants = Resolving.rebind, .grants_context = r, .resolve = Resolving.resolve, .resolve_context = r, .mismatch = request.mismatch, .keep_mailbox = request.keep_mailbox, .allocator = null, .memory_cap = std.math.maxInt(usize) };
    const code = Direct.restore(s.core, request.save.ptr, request.save.len, &options, &group, &result);
    if (code != .ok) {
        const reply = restoreError(s, entry, ref, code);
        for (entry.pending_trace.items) |line| s.gpa.free(line);
        entry.pending_trace.deinit(s.gpa);
        s.gpa.free(entry.name);
        s.gpa.destroy(entry);
        return reply;
    }
    defer Direct.restoreResultRelease(result);
    entry.group = group.?;
    if (s.inline_inputs) {
        entry.inline_trace = .{ .session = s, .entry = entry };
        if (entry.traced) _ = entry.group.group.setTrace(&entry.inline_trace.?.writer);
        entry.group.group.host_poll = inlinePoll;
        entry.group.group.host_poll_context = &entry.inline_trace.?;
    }
    s.groups.put(s.gpa, entry.name, entry) catch {
        Direct.groupRelease(entry.group);
        for (entry.pending_trace.items) |line| s.gpa.free(line);
        entry.pending_trace.deinit(s.gpa);
        s.gpa.free(entry.name);
        s.gpa.destroy(entry);
        return hostError(s.gpa, ref, .out_of_memory);
    };
    const res = result.?;
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    writeRestored(&o, entry, res) catch |e| return hostError(s.gpa, ref, if (e == error.OutOfMemory) .out_of_memory else .invalid_value);
    return finishOk(s, &o, entry);
}

fn writeRestored(o: *Out, entry: *GroupEntry, res: *const talk.RestoreResult) (Allocator.Error || error{NotEncodable})!void {
    // Host wrappers need handles for Scripts without pending Calls, and
    // Objects which were already disposed (and so needed no resolution).
    try o.raw("\"scripts\":[");
    for (entry.group.group.scripts.items, 0..) |script, i| {
        if (i > 0) try o.raw(",");
        try o.text(script.name);
    }
    try o.raw("],\"objects\":[");
    for (entry.group.group.objects.items, 0..) |object, i| {
        if (i > 0) try o.raw(",");
        try o.raw("[");
        try o.text(object.kind.name);
        try o.raw(",");
        try o.text(object.id);
        try o.raw("]");
    }
    try o.raw("],\"variablesOnly\":");
    try o.raw(if (res.variables_only) "true" else "false");
    try o.raw(",\"pending\":[");
    for (res.pending, 0..) |p, i| {
        if (i > 0) try o.raw(",");
        const id = p.id[0..p.id_len];
        try o.raw("{\"call\":");
        try o.text(id);
        try o.raw(",\"script\":");
        try o.text(p.script[0..p.script_len]);
        try o.raw(",\"grant\":");
        try o.text(p.grant[0..p.grant_len]);
        try o.raw(",\"operation\":");
        try o.text(p.operation[0..p.operation_len]);
        try o.raw(",\"args\":[");
        if (entry.group.group.callById(id)) |c| {
            for (c.args, 0..) |v, k| {
                if (k > 0) try o.raw(",");
                try o.value(v);
            }
        }
        try o.raw("]");
        if (entry.group.group.callById(id)) |c| {
            if (entry.group.group.script(c.script)) |script| if (script.grant(c.grant)) |grant| {
                try o.raw(",\"capability\":");
                try o.text(grant.grant.capability.name);
            };
            try o.raw(",\"run\":");
            try o.text(c.run);
            try o.raw(",\"segment\":");
            try o.text(c.segment);
            try o.raw(",\"now\":");
            try o.instant(entry.gpa, c.now);
        }
        try o.raw("}");
    }
    try o.raw("],\"disposed\":[");
    for (res.disposed, 0..) |d, i| {
        if (i > 0) try o.raw(",");
        try o.raw("[");
        try o.text(d.kind[0..d.kind_len]);
        try o.raw(",");
        try o.text(d.id[0..d.id_len]);
        try o.raw("]");
    }
    try o.raw("]");
    inline for (.{ .{ "reloaded", "reloaded" }, .{ "discardedRuns", "discarded" }, .{ "droppedMessages", "dropped" }, .{ "abandonedCalls", "abandoned" } }) |f| {
        try o.raw(",\"" ++ f[0] ++ "\":[");
        for (@field(res, f[1]), 0..) |id, i| {
            if (i > 0) try o.raw(",");
            try o.text(id.data[0..id.len]);
        }
        try o.raw("]");
    }
    try o.raw(",");
    o.climbed = entry.climb;
    if (res.reports) |reports| try writeHeld(o, &reports.held) else try o.raw("\"reports\":[]");
}

/// `settle`: a restored pending call's `settlement`, `{answer}`, `{fail}`,
/// `{reissue: true}` or `{adopt: true}`; an adopted call is then answered
/// with `answer` or `fail`.
fn settleRestoredReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const call_id = asText(field(msg, "call")) orelse return hostError(s.gpa, ref, .invalid_value);
    const given = field(msg, "settlement") orelse return hostError(s.gpa, ref, .invalid_value);
    if (given != .object or given.object.count() != 1) return hostError(s.gpa, ref, .invalid_value);
    var st: talk.Settlement = .{ .answer = null, .fail = null, .reissue = false, .adopt = false };
    var answer: ?*Value = null;
    defer if (answer) |v| v.release();
    var data: ?*Value = null;
    defer if (data) |v| v.release();
    var failure: talk.ScriptError = undefined;
    if (field(given, "answer")) |j| {
        answer = decodeValue(s.gpa, j, entry) catch |e| return hostError(s.gpa, ref, decodeError(e));
        st.answer = answer;
    } else if (field(given, "fail")) |e| {
        const ecode = asText(field(e, "code")) orelse return hostError(s.gpa, ref, .invalid_value);
        const emessage = asText(field(e, "message"));
        if (field(e, "data")) |d| if (d != .null) {
            data = decodeValue(s.gpa, d, entry) catch |err| return hostError(s.gpa, ref, decodeError(err));
        };
        failure = .{ .code = ecode.ptr, .code_len = ecode.len, .message = if (emessage) |m| m.ptr else null, .message_len = if (emessage) |m| m.len else 0, .data = data };
        st.fail = &failure;
    } else if (field(given, "reissue")) |j| {
        st.reissue = asBool(j) orelse false;
    } else if (field(given, "adopt")) |j| {
        st.adopt = asBool(j) orelse false;
    }
    var adopted: ?*caps.Call = null;
    var ack = batch_wire.Completion.init(s, entry, ref) catch return oomReply();
    defer ack.deinit();
    const code = Direct.settle(entry.group, call_id.ptr, call_id.len, &st, &adopted);
    if (code != .ok) return hostError(s.gpa, ref, code);
    // An adopted call is the Host's to answer, like a started one.
    if (st.adopt) entry.track(call_id);
    if (ack.take()) |reply| return reply;
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    return finishOk(s, &o, entry);
}

/// `call`: a Request to a Function Value's Home Script, with `fn`, `args`
/// and `limits`.
fn callReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const f = decodeValue(s.gpa, field(msg, "fn") orelse return hostError(s.gpa, ref, .invalid_value), entry) catch |e| return hostError(s.gpa, ref, decodeError(e));
    defer f.release();
    var args: std.ArrayList(*Value) = .empty;
    defer {
        for (args.items) |v| v.release();
        args.deinit(s.gpa);
    }
    if (field(msg, "args")) |given| {
        if (given != .array) return hostError(s.gpa, ref, .invalid_value);
        for (given.array.items) |item| {
            const v = decodeValue(s.gpa, item, entry) catch |e| return hostError(s.gpa, ref, decodeError(e));
            args.append(s.gpa, v) catch {
                v.release();
                return hostError(s.gpa, ref, .out_of_memory);
            };
        }
    }
    var id = switch (admit(entry, .{ .how = .{ .call = f }, .args = args.items, .limits = overrideOfJson(field(msg, "limits")) })) {
        .id => |id| id,
        .code => |code| return hostError(s.gpa, ref, code),
    };
    defer Direct.ownedBytesRelease(&id);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw("\"delivery\":") catch {};
    o.text(if (id.data) |d| d[0..id.len] else "") catch {};
    return finishOk(s, &o, entry);
}

/// Admits a Function call with the ordinary checks and records. Staleness
/// is found at the drain, and arity when it runs.
fn admitCall(entry: *GroupEntry, f: *Value, args: []*Value, limits: Override) Admitted {
    var override_slot: talk.LimitOverride = undefined;
    const override: ?*talk.LimitOverride = switch (limits) {
        .none => null,
        .given => |o| blk: {
            override_slot = o;
            break :blk &override_slot;
        },
        .refused => |refused| {
            // The sentinel for an override the binding can't represent.
            entry.group.group.refuseCall(f, args, refused, "invalid value");
            return .{ .code = .invalid_value };
        },
    };
    var id: talk.Buffer = .{};
    var pending: ?*talk.Pending = null;
    const code = Direct.call(entry.group, f, args.ptr, args.len, override, &id, &pending);
    if (code != .ok) return .{ .code = code };
    Direct.pendingRelease(pending);
    return .{ .id = id };
}

/// `export-manifest`: `kind`, `version`, `grants` (`{name: handle}`),
/// `libraries` (identities), `messages` (`[{name, args, receivers,
/// description?, examples?}]`),
/// `objectKinds` (names), `objects` (`{name: kind}`) and `ownerKind`
/// (a name, optional), replying the
/// Host Manifest's bytes.
fn exportManifestReply(s: *Session, msg: Json, ref: i64) []u8 {
    var scratch: std.heap.ArenaAllocator = .init(s.gpa);
    defer scratch.deinit();
    const a = scratch.allocator();
    var shapes: std.ArrayList(*caps.Shape) = .empty;
    defer for (shapes.items) |x| x.release();
    const spec = manifestSpecOf(s, a, msg, &shapes) catch |e| return hostError(s.gpa, ref, if (e == error.OutOfMemory) .out_of_memory else .invalid_value);
    var buf: talk.Buffer = .{};
    const code = Direct.exportManifest(&spec, &buf);
    if (code != .ok) return hostError(s.gpa, ref, code);
    defer Direct.ownedBytesRelease(&buf);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw("\"manifest\":") catch {};
    o.bytesTag(s.gpa, if (buf.data) |d| d[0..buf.len] else "") catch return oomReply();
    return finishOk(s, &o, null);
}

fn manifestSpecOf(s: *Session, a: Allocator, msg: Json, shapes: *std.ArrayList(*caps.Shape)) (Allocator.Error || Invalid)!talk.ManifestSpec {
    const kind = asText(field(msg, "kind")) orelse return error.InvalidValue;
    const version = asText(field(msg, "version")) orelse return error.InvalidValue;
    var grants: []talk.LoadGrant = &.{};
    if (field(msg, "grants")) |g| {
        if (g != .object) return error.InvalidValue;
        grants = try a.alloc(talk.LoadGrant, g.object.count());
        for (g.object.keys(), g.object.values(), grants) |k, v, *slot| {
            const h = asInt(v) orelse return error.InvalidValue;
            if (h < 1 or h > @as(i64, @intCast(s.grants.items.len))) return error.InvalidValue;
            slot.* = .{ .name = k.ptr, .name_len = k.len, .grant = s.grants.items[@intCast(h - 1)] };
        }
    }
    var libraries: []*const machine.Library = &.{};
    if (field(msg, "libraries")) |given| {
        if (given != .array) return error.InvalidValue;
        libraries = try a.alloc(*const machine.Library, given.array.items.len);
        for (given.array.items, libraries) |item, *slot| slot.* = libraryOf(s, item) orelse return error.InvalidValue;
    }
    var messages: []talk.MessageDecl = &.{};
    if (field(msg, "messages")) |given| {
        if (given != .array) return error.InvalidValue;
        messages = try a.alloc(talk.MessageDecl, given.array.items.len);
        for (given.array.items, messages) |item, *slot| {
            const name = asText(field(item, "name")) orelse return error.InvalidValue;
            const args_json = field(item, "args") orelse Json{ .array = .init(a) };
            if (args_json != .array) return error.InvalidValue;
            const args = try a.alloc(*const caps.Shape, args_json.array.items.len);
            for (args_json.array.items, args) |arg, *x| {
                const shape = try caps.Shape.fromJson(s.gpa, arg);
                shapes.append(a, shape) catch |e| {
                    shape.release();
                    return e;
                };
                x.* = shape;
            }
            const receivers_json = field(item, "receivers") orelse Json{ .array = .init(a) };
            if (receivers_json != .array) return error.InvalidValue;
            const receivers = try a.alloc(*const objects.Kind, receivers_json.array.items.len);
            for (receivers_json.array.items, receivers) |r, *x| x.* = kindNamed(s, asText(r) orelse return error.InvalidValue) orelse return error.InvalidValue;
            const description = if (field(item, "description")) |d| asText(d) orelse return error.InvalidValue else "";
            const examples_json = field(item, "examples") orelse Json{ .array = .init(a) };
            if (examples_json != .array) return error.InvalidValue;
            const examples = try a.alloc(?[*]const u8, examples_json.array.items.len);
            const examples_lens = try a.alloc(usize, examples_json.array.items.len);
            for (examples_json.array.items, examples, examples_lens) |e, *x, *n| {
                const text = asText(e) orelse return error.InvalidValue;
                x.* = text.ptr;
                n.* = text.len;
            }
            slot.* = .{ .name = name.ptr, .name_len = name.len, .args = args.ptr, .args_len = args.len, .receivers = receivers.ptr, .receivers_len = receivers.len, .description = description.ptr, .description_len = description.len, .examples = examples.ptr, .examples_lens = examples_lens.ptr, .examples_len = examples.len };
        }
    }
    var kinds: []*const objects.Kind = &.{};
    if (field(msg, "objectKinds")) |given| {
        if (given != .array) return error.InvalidValue;
        kinds = try a.alloc(*const objects.Kind, given.array.items.len);
        for (given.array.items, kinds) |k, *x| x.* = kindNamed(s, asText(k) orelse return error.InvalidValue) orelse return error.InvalidValue;
    }
    var well_known: []talk.ManifestObject = &.{};
    if (field(msg, "objects")) |given| {
        if (given != .object) return error.InvalidValue;
        well_known = try a.alloc(talk.ManifestObject, given.object.count());
        for (given.object.keys(), given.object.values(), well_known) |k, v, *slot| {
            const kind_of = kindNamed(s, asText(v) orelse return error.InvalidValue) orelse return error.InvalidValue;
            slot.* = .{ .name = k.ptr, .name_len = k.len, .kind = kind_of };
        }
    }
    const owner_kind = if (field(msg, "ownerKind")) |o| kindNamed(s, asText(o) orelse return error.InvalidValue) orelse return error.InvalidValue else null;
    return .{ .kind = kind.ptr, .kind_len = kind.len, .version = version.ptr, .version_len = version.len, .grants = grants.ptr, .grants_len = grants.len, .libraries = libraries.ptr, .libraries_len = libraries.len, .messages = messages.ptr, .messages_len = messages.len, .object_kinds = kinds.ptr, .object_kinds_len = kinds.len, .objects = well_known.ptr, .objects_len = well_known.len, .owner_kind = owner_kind };
}

/// An Operation's context, owned by the Session; its mode is set once the
/// Capability is defined.
fn newOpContext(s: *Session, capability: []const u8, operation: []const u8) Allocator.Error!*OpContext {
    const cap = try s.gpa.dupe(u8, capability);
    errdefer s.gpa.free(cap);
    const op = try s.gpa.dupe(u8, operation);
    errdefer s.gpa.free(op);
    const oc = try s.gpa.create(OpContext);
    errdefer s.gpa.destroy(oc);
    oc.* = .{ .session = s, .capability = cap, .operation = op, .mode = .immediate };
    try s.op_contexts.append(s.gpa, oc);
    return oc;
}

/// `standard-capability`: `name` and `costs` (`{operation: {fuel,
/// alloc}}`). Each Operation the Host implements reaches it as an `op`
/// need, as a defined Capability's does; `clock` is the Core's own.
/// `store` waits on its lifecycle needs, and `sqlite` isn't offered.
fn standardCapabilityReply(s: *Session, msg: Json, ref: i64) []u8 {
    const name = asText(field(msg, "name")) orelse return hostError(s.gpa, ref, .invalid_value);
    const which = std.meta.stringToEnum(talk.StandardWhich, name) orelse return hostError(s.gpa, ref, .invalid_value);
    if (which == .sqlite) return protocolError(s.gpa, ref, "unknown or unsupported message");
    const names = talk.standardOperations(which);
    const given = field(msg, "costs") orelse return hostError(s.gpa, ref, .invalid_value);
    if (given != .object) return hostError(s.gpa, ref, .invalid_value);
    var entries: std.ArrayList(talk.NamedCost) = .empty;
    defer entries.deinit(s.gpa);
    for (given.object.keys(), given.object.values()) |k, v| {
        const fuel = asInt(field(v, "fuel") orelse return hostError(s.gpa, ref, .invalid_value)) orelse return hostError(s.gpa, ref, .invalid_value);
        const alloc = if (field(v, "alloc")) |x| asInt(x) orelse return hostError(s.gpa, ref, .invalid_value) else 0;
        entries.append(s.gpa, .{ .name = k.ptr, .name_len = k.len, .cost = .{ .fuel = fuel, .alloc = alloc } }) catch return hostError(s.gpa, ref, .out_of_memory);
    }
    const costs: talk.Costs = .{ .entries = entries.items.ptr, .len = entries.items.len };
    // The Core answers `clock.now` itself.
    const hosted = if (which == .clock) 0 else names.len;
    var own: [8]?caps.HostFn = @splat(null);
    var made: [8]*OpContext = undefined;
    // `http` offers the Operations its costs name.
    var contexts: usize = 0;
    for (names[0..hosted], 0..) |op, i| {
        if (which == .http and given.object.get(op) == null) continue;
        made[contexts] = newOpContext(s, name, op) catch return hostError(s.gpa, ref, .out_of_memory);
        own[i] = .{ .call = opCall, .context = made[contexts] };
        contexts += 1;
    }
    // `store`'s lifecycle hooks are one Coordinator's, whatever the
    // binding, and reach the Host as `effect` needs; its release hook as
    // `release` needs.
    var coordinator_of: ?caps.CoordinatorOf = null;
    var release: ?caps.ReleaseHook = null;
    if (which == .store) {
        const one = s.gpa.create(EffectContext) catch return hostError(s.gpa, ref, .out_of_memory);
        one.* = .{ .session = s };
        s.effect_contexts.append(s.gpa, one) catch {
            s.gpa.destroy(one);
            return hostError(s.gpa, ref, .out_of_memory);
        };
        coordinator_of = .{ .call = storeCoordinatorOf, .context = one };
        release = .{ .call = releaseHook, .context = s };
    }
    var def: ?*caps.Capability = null;
    const code = talk.defineStandardZigWith(s.core, which, own[0..hosted], &costs, coordinator_of, release, &def);
    if (code != .ok) return hostError(s.gpa, ref, code);
    // Each context takes its Operation's declared mode.
    for (made[0..contexts]) |oc| for (def.?.operations) |op| if (std.mem.eql(u8, op.name, oc.operation)) {
        oc.mode = op.mode;
    };
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    return finishOk(s, &o, null);
}

/// Current Script/extension sources and their transitive Library sources.
fn scriptUnitsReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const script = scriptOf(entry, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const home = entry.group.group.script(script.name) orelse return hostError(s.gpa, ref, .invalid_value);
    var libraries: std.ArrayList(*machine.Library) = .empty;
    defer libraries.deinit(s.gpa);
    libraries.appendSlice(s.gpa, home.extensions.items) catch return oomReply();
    libraries.appendSlice(s.gpa, home.imports) catch return oomReply();
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw("\"units\":[") catch return oomReply();
    writeSourceUnit(&o, s.gpa, home.name, home.source, machine.codeIdentity(home.name, home.source, .script, home.imports)) catch return oomReply();
    var i: usize = 0;
    while (i < libraries.items.len) : (i += 1) {
        const library = libraries.items[i];
        o.raw(",") catch return oomReply();
        writeSourceUnit(&o, s.gpa, library.name, library.source, library.identity) catch return oomReply();
        for (library.imports) |imported| {
            if (std.mem.indexOfScalar(*machine.Library, libraries.items, imported) == null) libraries.append(s.gpa, imported) catch return oomReply();
        }
    }
    o.raw("]") catch return oomReply();
    // This query observes source only: no vars snapshot, Trace or execution.
    return finishOk(s, &o, null);
}

/// `libraries`: the user Libraries the Group holds now, as `[{name,
/// identity}]` in the order it added them, including those a replacement
/// recompiled. It reads the Group without changing it: no Trace line.
fn librariesReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw("\"libraries\":[") catch return oomReply();
    for (entry.group.group.heldLibraries(), 0..) |l, i| {
        if (i > 0) o.raw(",") catch return oomReply();
        o.raw("{\"name\":") catch return oomReply();
        o.text(l.name) catch return oomReply();
        o.raw(",\"identity\":") catch return oomReply();
        o.bytesTag(s.gpa, &l.identity) catch return oomReply();
        o.raw("}") catch return oomReply();
    }
    o.raw("]") catch return oomReply();
    return finishOk(s, &o, null);
}

fn writeSourceUnit(o: *Out, gpa: Allocator, name: []const u8, source: []const u8, identity: [32]u8) Allocator.Error!void {
    try o.raw("{\"name\":");
    try o.text(name);
    try o.raw(",\"source\":");
    try o.text(source);
    try o.raw(",\"identity\":");
    try o.bytesTag(gpa, &identity);
    try o.raw("}");
}

/// The Script a message names, in its Group.
fn scriptOf(entry: *GroupEntry, msg: Json) ?*talk.Script {
    const name = asText(field(msg, "script")) orelse return null;
    return Direct.groupScript(entry.group, name.ptr, name.len);
}

fn countersReply(s: *Session, msg: Json, ref: i64) []u8 {
    // The shared reactor harness (tools/wasi/check.py) holds both
    // reactors to a protocol error for counters naming a Group or
    // Script the instance doesn't hold.
    const entry = groupOf(s, msg) orelse return protocolError(s.gpa, ref, "unknown group");
    const script = scriptOf(entry, msg) orelse return protocolError(s.gpa, ref, "unknown script");
    var read: talk.Counters = undefined;
    Direct.scriptCounters(script, &read);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    o.raw("\"fuelTotal\":") catch {};
    o.int(read.fuel_total) catch {};
    o.raw(",\"allocTotal\":") catch {};
    o.int(read.alloc_total) catch {};
    o.raw(",\"runs\":") catch {};
    o.int(read.runs) catch {};
    o.raw(",\"faults\":") catch {};
    o.int(read.faults) catch {};
    o.raw(",\"persistentState\":") catch {};
    o.int(read.persistent_state) catch {};
    o.raw(",\"mailboxLen\":") catch {};
    o.int(read.mailbox_len) catch {};
    return finishOk(s, &o, entry);
}

/// `stop`, `cancel-run`, `rewind-run` and `revoke`: Host Inputs that land
/// at the next Pump (or its next crossing), queued by the Core call.
fn scriptControlReply(s: *Session, msg: Json, ref: i64, kind: enum { stop, cancel_run, rewind_run, revoke }) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const script = scriptOf(entry, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const code = switch (kind) {
        .stop => blk: {
            const reason = asText(field(msg, "reason")) orelse break :blk talk.HostErrorCode.invalid_value;
            break :blk Direct.scriptStop(script, reason.ptr, reason.len);
        },
        .cancel_run => blk: {
            const run = asText(field(msg, "run")) orelse break :blk talk.HostErrorCode.invalid_value;
            break :blk Direct.scriptCancelRun(script, run.ptr, run.len);
        },
        .rewind_run => blk: {
            const run = asText(field(msg, "run")) orelse break :blk talk.HostErrorCode.invalid_value;
            break :blk Direct.scriptRewindRun(script, run.ptr, run.len);
        },
        .revoke => blk: {
            const grant = asText(field(msg, "grant")) orelse break :blk talk.HostErrorCode.invalid_value;
            break :blk Direct.scriptRevoke(script, grant.ptr, grant.len);
        },
    };
    if (code != .ok) return hostError(s.gpa, ref, code);
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    return finishOk(s, &o, entry);
}

fn cancelDeliveryReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const delivery = asText(field(msg, "delivery")) orelse return hostError(s.gpa, ref, .invalid_value);
    var ack = batch_wire.Completion.init(s, entry, ref) catch return oomReply();
    defer ack.deinit();
    const code = Direct.cancelDelivery(entry.group, delivery.ptr, delivery.len);
    if (code != .ok) return hostError(s.gpa, ref, code);
    if (ack.take()) |reply| return reply;
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    return finishOk(s, &o, entry);
}

/// Handles one frame and returns its reply frame, owned by the caller
/// (free it with `freeReply`). Never fails: a malformed frame is a
/// protocol error, and the instance carries on.
pub fn handle(s: *Session, frame: []const u8) []u8 {
    const reply = transport(s, frame);
    return if (reply.borrowed) s.gpa.dupe(u8, reply.bytes) catch oomReply() else reply.bytes;
}

pub const Reply = struct {
    bytes: []u8 = &.{},
    borrowed: bool = false,

    pub fn release(self: Reply, a: Allocator) void {
        if (!self.borrowed) freeReply(a, self.bytes);
    }
};

/// A borrowed response lasts through this frame's last output chunk.
pub fn transport(s: *Session, frame: []const u8) Reply {
    if (s.batch_reload) {
        if (batch_wire.reserved(s, frame)) |bytes| return .{ .bytes = @constCast(bytes), .borrowed = true };
    }
    return .{ .bytes = ordinary(s, frame) };
}

fn ordinary(s: *Session, frame: []const u8) []u8 {
    handling = s;
    defer handling = null;
    s.reply_error = false;
    const previous_ref = s.active_ref;
    defer s.active_ref = previous_ref;
    // The binary prefix is not JSON: identify it before UTF-8 or JSON.
    if (std.mem.startsWith(u8, frame, rp.prefix[0..3])) return handleBinary(s, frame);
    const reply = handleFrame(s, frame);
    if (!s.crossing_trace or !s.reply_error) return reply;
    // Errors retain the records made by the refused Host Input. Callback
    // records held in the machine are still held until their crossing returns.
    const parsed = std.json.parseFromSlice(Json, s.gpa, frame, .{ .parse_numbers = false, .max_value_len = frame.len }) catch return reply;
    defer parsed.deinit();
    const m = asText(field(parsed.value, "m")) orelse "";
    if (std.mem.eql(u8, m, "live-runs") or batch_wire.operation(m)) return reply;
    const entry = groupOf(s, parsed.value) orelse return reply;
    return withTrace(s, entry, reply);
}

fn handleFrame(s: *Session, frame: []const u8) []u8 {
    if (!std.unicode.utf8ValidateSlice(frame)) return protocolError(s.gpa, 0, "the frame is not UTF-8");
    const parsed = std.json.parseFromSlice(Json, s.gpa, frame, .{ .parse_numbers = false, .max_value_len = frame.len }) catch |e| return if (e == error.OutOfMemory) oomReply() else protocolError(s.gpa, 0, "the frame is not JSON");
    defer parsed.deinit();
    const msg = parsed.value;
    if (msg != .object) return protocolError(s.gpa, 0, "the frame is not an object");
    const ref = asInt(field(msg, "ref")) orelse return protocolError(s.gpa, 0, "no ref");
    const m = asText(field(msg, "m")) orelse return protocolError(s.gpa, ref, "no message name");
    if (s.extension_on) if (s.extension.?.handle(s.extension.?.context, s, msg, ref, m)) |reply| return reply;
    if (std.mem.eql(u8, m, "load")) return handleLoad(s, ref, .{
        .group = asText(field(msg, "group")),
        .refuse_worker = asBool(field(msg, "refuseWorker")) orelse false,
        .load = envelope_codec.fromJson(envelope.Load, msg),
    });
    return handleMessage(s, msg, ref, m, frame);
}

fn handleMessage(s: *Session, msg: Json, ref: i64, m: []const u8, frame: []const u8) []u8 {
    s.active_ref = ref;
    if (!s.batch_reload and batch_wire.operation(m)) return protocolError(s.gpa, ref, "unsupported feature");
    if (!s.live_runs and std.mem.eql(u8, m, "live-runs")) return protocolError(s.gpa, ref, "unsupported feature");
    if (s.group_exchanges and s.restoring == null) {
        // Each Group's exchange gates only that Group's frames. A frame
        // naming no Group, or one not made yet, waits on no exchange.
        if (groupOf(s, msg)) |entry| {
            s.x.load(entry);
        } else if (std.mem.eql(u8, m, "restore") and anyExchangeOpen(s)) {
            return protocolError(s.gpa, ref, "a Group's exchange is open");
        } else if (!messageIn(m, &.{ "op-result", "prop-result", "effect-result", "trace-result", "release-result", "resolve-result" })) {
            return dispatch(s, msg, ref, m, frame);
        }
    }
    if (s.restoring) |r| {
        // Binding callbacks may declare and select a fresh Grant before
        // answering. No Group work is admitted into the restore.
        if (ref != r.ref and std.mem.eql(u8, m, "define-capability")) return defineCapabilityReply(s, msg, ref);
        if (ref != r.ref and std.mem.eql(u8, m, "grant")) return grantReply(s, msg, ref);
        if (ref != r.ref or !std.mem.eql(u8, m, "resolve-result")) return protocolError(s.gpa, ref, "a restore is waiting for its resolve-result");
        return resolveResultReply(s, msg, ref);
    }
    if (s.batch_reload) if (groupOf(s, msg)) |e| {
        if (e.batch.waiting() and e.batch.active.?.decision.releases.waiting == ref) return protocolError(s.gpa, ref, "waiting for release-result");
        if (e.batch.waiting() and !messageIn(m, &.{ "answer", "fail", "cancel-delivery", "cancel-correlated", "settle" })) {
            if (std.mem.endsWith(u8, m, "-result") or std.mem.eql(u8, m, "drop-group")) return protocolError(s.gpa, ref, "waiting for release-result");
            if (batch_wire.operation(m) or messageIn(m, &.{ "pump", "reload", "save", "inspect", "live-runs", "fingerprint", "counters", "grants", "libraries", "state-fingerprint" })) return hostError(s.gpa, ref, .reentrant_call);
        }
        if (e.batch.active != null and !batch_wire.operation(m) and !messageIn(m, &.{ "answer", "fail", "cancel-delivery", "cancel-correlated", "settle", "live-runs", "inspect", "counters", "grants", "libraries", "fingerprint", "state-fingerprint", "queued-inputs", "drop-group", "script-units" })) return hostError(s.gpa, ref, .reload_busy);
    };
    switch (s.x.gate(ref, jsonFrame(m), groupOf(s, msg))) {
        .dispatch => {},
        .admit => |worker_ref| return pausedAdmission(s, msg, ref, m, s.x.paused(worker_ref)),
        .refuse => |why| return protocolError(s.gpa, ref, refusalDetail(why)),
        .result => |kind| return answerNeed(s, msg, ref, switch (kind) {
            .op => .op,
            .prop => .prop,
            .effect => .effect,
        }),
        .trace_result => return goOn(s, ref, s.x.traceTaken()),
        .release_result => return answerNeed(s, msg, ref, .release),
    }
    // The binding may have refused a worker while this export was still
    // running, then reached this boundary before servicing its queued frame.
    if (s.inline_inputs and (asBool(field(msg, "refuseWorker")) orelse false)) {
        const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
        if (!messageIn(m, &.{ "reload", "extend", "add-library", "replace-library", "cancel-causal-work", "pump", "save", "fingerprint", "state-fingerprint", "live-runs", "inspect", "grants", "counters" })) return protocolError(s.gpa, ref, "refuseWorker requires a worker message");
        recordWorkerRefusal(s, entry, msg, m);
        return hostError(s.gpa, ref, .reentrant_call);
    }
    return dispatch(s, msg, ref, m, frame);
}

fn dispatch(s: *Session, msg: Json, ref: i64, m: []const u8, frame: []const u8) []u8 {
    if (s.batch_reload and batch_wire.operation(m)) {
        const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
        return batch_wire.dispatch(s, entry, msg, ref, m) catch |err| hostError(s.gpa, ref, talk.status(err));
    }
    if (std.mem.eql(u8, m, "hello")) {
        if ((asInt(field(msg, "protocol")) orelse -1) != protocol_version) return protocolError(s.gpa, ref, "unknown protocol");
        if (field(msg, "features")) |features| {
            if (features != .array) return protocolError(s.gpa, ref, "features must be text names");
            var early = s.early_abandoned;
            var requested_early = false;
            var crossing_trace = s.crossing_trace;
            var climb = s.climb;
            var gone = s.gone;
            var function_metadata = s.function_metadata;
            var core_errors = s.core_errors;
            var inline_inputs = s.inline_inputs;
            var chunked_wasi = s.chunked_wasi;
            var analyses = s.analysis;
            var group_exchanges = s.group_exchanges;
            var target_holds = false;
            var target_retirement = false;
            var causal_work = false;
            var paused_inputs = false;
            var object_elements = s.object_elements;
            var queued_inputs = s.queued_inputs;
            var live_runs = s.live_runs;
            var batch_reload = s.batch_reload;
            var broadcast_drained = s.broadcast_drained;
            var request_pump = s.request_pump;
            var callbacks = s.callbacks;
            var settlements = s.settlements;
            var load_fields = s.load_fields;
            var queue_fields = s.queue_fields;
            var extension_on = s.extension_on;
            for (features.array.items) |feature| {
                const name = asText(feature) orelse return protocolError(s.gpa, ref, "features must be text names");
                if (std.mem.eql(u8, name, rp.feature_fields)) {
                    // It does not imply `binary-frames-v1`, which this Core lacks.
                    request_pump = true;
                } else if (std.mem.eql(u8, name, rp.feature_load)) {
                    load_fields = true;
                } else if (std.mem.eql(u8, name, rp.feature_callbacks)) {
                    callbacks = true;
                } else if (std.mem.eql(u8, name, rp.feature_settlements)) {
                    settlements = true;
                } else if (std.mem.eql(u8, name, rp.feature_queue)) {
                    queue_fields = true;
                } else if (std.mem.eql(u8, name, "abandoned-before-needs-v1")) {
                    early = true;
                    requested_early = true;
                } else if (std.mem.eql(u8, name, "crossing-trace-v1")) {
                    crossing_trace = true;
                } else if (std.mem.eql(u8, name, "climb-v1")) {
                    climb = true;
                } else if (std.mem.eql(u8, name, "function-gone-v1")) {
                    gone = true;
                } else if (std.mem.eql(u8, name, "function-metadata-v1")) {
                    function_metadata = true;
                } else if (std.mem.eql(u8, name, "core-message-v1")) {
                    core_errors = true;
                } else if (std.mem.eql(u8, name, "analysis-v1")) {
                    analyses = true;
                } else if (std.mem.eql(u8, name, "group-exchanges-v1")) {
                    group_exchanges = true;
                } else if (std.mem.eql(u8, name, "queued-inputs-v1")) {
                    queued_inputs = true;
                } else if (std.mem.eql(u8, name, "batch-reload-v1")) {
                    batch_reload = true;
                } else if (std.mem.eql(u8, name, "live-runs-v1")) {
                    live_runs = true;
                } else if (std.mem.eql(u8, name, "object-elements-v1")) {
                    object_elements = true;
                } else if (std.mem.eql(u8, name, "chunked-wasi-v1") and builtin.target.os.tag == .wasi) {
                    chunked_wasi = true;
                } else if (std.mem.eql(u8, name, "inline-inputs-v1") and s.inline_io != null) {
                    inline_inputs = true;
                } else if (s.extension != null and std.mem.eql(u8, name, s.extension.?.feature)) {
                    extension_on = true;
                } else if (std.mem.eql(u8, name, "target-holds-v1")) {
                    target_holds = true;
                } else if (std.mem.eql(u8, name, "target-retirement-v1")) {
                    target_retirement = true;
                } else if (std.mem.eql(u8, name, "broadcast-drained-v1")) {
                    broadcast_drained = true;
                } else if (std.mem.eql(u8, name, "cancel-causal-work-v1")) {
                    causal_work = true;
                } else if (std.mem.eql(u8, name, "paused-inputs-v1")) {
                    paused_inputs = true;
                } else if (std.mem.eql(u8, name, "standard-refinements-v1")) {
                    // This feature adds declaration and binding fields, with no per-Group state.
                } else if (!std.mem.eql(u8, name, "restore-bindings-v1")) return protocolError(s.gpa, ref, "unsupported feature");
            }
            if (batch_reload and !group_exchanges) return protocolError(s.gpa, ref, "batch-reload-v1 needs group-exchanges-v1");
            if (settlements and !request_pump) return protocolError(s.gpa, ref, "settlements-fields-v1 needs request-pump-fields-v1");
            if (queue_fields and !request_pump) return protocolError(s.gpa, ref, "queue-fields-v1 needs request-pump-fields-v1");
            if (target_holds and !paused_inputs) return protocolError(s.gpa, ref, "target-holds-v1 needs paused-inputs-v1");
            if (target_retirement and !target_holds) return protocolError(s.gpa, ref, "target-retirement-v1 needs target-holds-v1");
            if (causal_work and (!paused_inputs or !requested_early)) return protocolError(s.gpa, ref, "cancel-causal-work-v1 needs paused-inputs-v1 and abandoned-before-needs-v1");
            if (causal_work) s.causal_work = true;
            if (target_holds) s.target_holds = true;
            if (target_retirement) s.target_retirement = true;
            s.request_pump = request_pump;
            s.callbacks = callbacks;
            s.settlements = settlements;
            s.load_fields = load_fields;
            s.queue_fields = queue_fields;
            s.early_abandoned = early;
            s.crossing_trace = crossing_trace;
            s.climb = climb;
            s.gone = gone;
            s.function_metadata = function_metadata;
            s.core_errors = core_errors;
            s.inline_inputs = inline_inputs;
            s.chunked_wasi = chunked_wasi;
            s.analysis = analyses;
            s.group_exchanges = group_exchanges;
            s.object_elements = object_elements;
            s.queued_inputs = queued_inputs;
            s.live_runs = live_runs;
            s.batch_reload = batch_reload;
            s.broadcast_drained = broadcast_drained;
            s.extension_on = extension_on;
        }
        return helloReply(s, ref);
    } else if (std.mem.eql(u8, m, "add")) {
        return addReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "explain")) {
        return explainReply(s, msg, ref);
    } else if (s.analysis and std.mem.eql(u8, m, "analyze-entry")) {
        return analyzeEntryReply(s, msg, ref);
    } else if (s.analysis and std.mem.eql(u8, m, "analyze-source")) {
        return analyzeSourceReply(s, msg, ref);
    } else if (s.analysis and std.mem.eql(u8, m, "analysis-catalogue")) {
        return analysisCatalogueReply(s, ref);
    } else if (s.analysis and std.mem.eql(u8, m, "message-name")) {
        return messageNameReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "define-capability")) {
        return defineCapabilityReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "grant")) {
        return grantReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "new-group")) {
        return newGroupReply(s, msg, ref);
    } else if (s.group_exchanges and std.mem.eql(u8, m, "drop-group")) {
        return dropGroupReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "deliver")) {
        return queuedReply(s, msg, ref, .deliver);
    } else if (std.mem.eql(u8, m, "request")) {
        return queuedReply(s, msg, ref, .request);
    } else if (std.mem.eql(u8, m, "decide")) {
        return queuedReply(s, msg, ref, .decide);
    } else if (std.mem.eql(u8, m, "broadcast")) {
        return queuedReply(s, msg, ref, .broadcast);
    } else if (std.mem.eql(u8, m, "pump")) {
        return pumpReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "request-charge")) {
        return requestChargeReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "answer")) {
        return settleReply(s, msg, ref, false);
    } else if (std.mem.eql(u8, m, "fail")) {
        return settleReply(s, msg, ref, true);
    } else if (std.mem.eql(u8, m, "save")) {
        return saveReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "fingerprint")) {
        return fingerprintReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "state-fingerprint")) {
        return stateFingerprintReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "save-state-fingerprint")) {
        return saveStateFingerprintReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "define-object-kind")) {
        return defineObjectKindReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "object")) {
        return objectReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "set-parent")) {
        return objectInputReply(s, msg, ref, false);
    } else if (messageIn(m, &.{ "hold-target", "release-target", "cancel-target", "retire-target" })) {
        if (!s.target_holds) return protocolError(s.gpa, ref, "target-holds-v1 required");
        if (std.mem.eql(u8, m, "retire-target") and !s.target_retirement) return protocolError(s.gpa, ref, "target-retirement-v1 required");
        const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
        const object = objectOf(entry, field(msg, "object") orelse return hostError(s.gpa, ref, .invalid_value)) orelse return hostError(s.gpa, ref, .invalid_value);
        const code = if (std.mem.eql(u8, m, "hold-target")) Direct.holdTarget(entry.group, object) else if (std.mem.eql(u8, m, "release-target")) Direct.releaseTarget(entry.group, object) else if (std.mem.eql(u8, m, "cancel-target")) Direct.cancelTarget(entry.group, object) else Direct.retireTarget(entry.group, object);
        if (code != .ok) return hostError(s.gpa, ref, code);
        var o = Out.init(s.gpa);
        defer o.deinit();
        beginOk(&o, ref) catch return oomReply();
        return finishOk(s, &o, entry);
    } else if (std.mem.eql(u8, m, "dispose")) {
        return objectInputReply(s, msg, ref, true);
    } else if (std.mem.eql(u8, m, "compile-library")) {
        return compileLibraryReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "add-library")) {
        return libraryInputReply(s, msg, ref, false);
    } else if (std.mem.eql(u8, m, "cancel-causal-work")) {
        if (!s.causal_work) return protocolError(s.gpa, ref, "cancel-causal-work-v1 required");
        const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
        const given = field(msg, "ids") orelse return hostError(s.gpa, ref, .invalid_value);
        if (given != .array) return hostError(s.gpa, ref, .invalid_value);
        const ids = s.gpa.alloc([]const u8, given.array.items.len) catch return oomReply();
        defer s.gpa.free(ids);
        for (given.array.items, ids) |item, *slot| slot.* = asText(item) orelse return hostError(s.gpa, ref, .invalid_value);
        return runWork(s, ref, entry, .{ .causal = ids });
    } else if (std.mem.eql(u8, m, "replace-library")) {
        return libraryInputReply(s, msg, ref, true);
    } else if (std.mem.eql(u8, m, "reload")) {
        return changeCodeReply(s, msg, ref, false);
    } else if (std.mem.eql(u8, m, "extend")) {
        return changeCodeReply(s, msg, ref, true);
    } else if (std.mem.eql(u8, m, "standard-capability")) {
        return standardCapabilityReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "export-manifest")) {
        return exportManifestReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "call")) {
        return callReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "restore")) {
        return restoreReply(s, msg, ref, frame);
    } else if (std.mem.eql(u8, m, "settle")) {
        return settleRestoredReply(s, msg, ref);
    } else if (s.function_metadata and std.mem.eql(u8, m, "script-units")) {
        return scriptUnitsReply(s, msg, ref);
    } else if (s.live_runs and std.mem.eql(u8, m, "live-runs")) {
        return liveRunsReply(s, msg, ref) catch protocolError(s.gpa, ref, "out of memory");
    } else if (s.queued_inputs and std.mem.eql(u8, m, "queued-inputs")) {
        return queuedInputsReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "libraries")) {
        return librariesReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "inspect")) {
        return inspectReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "grants")) {
        return grantsReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "counters")) {
        return countersReply(s, msg, ref);
    } else if (std.mem.eql(u8, m, "stop")) {
        return scriptControlReply(s, msg, ref, .stop);
    } else if (std.mem.eql(u8, m, "cancel-run")) {
        return scriptControlReply(s, msg, ref, .cancel_run);
    } else if (std.mem.eql(u8, m, "rewind-run")) {
        return scriptControlReply(s, msg, ref, .rewind_run);
    } else if (std.mem.eql(u8, m, "revoke")) {
        return scriptControlReply(s, msg, ref, .revoke);
    } else if (std.mem.eql(u8, m, "cancel-delivery")) {
        return cancelDeliveryReply(s, msg, ref);
    } else if (s.request_pump and std.mem.eql(u8, m, "cancel-correlated")) {
        return cancelCorrelatedReply(s, msg, ref);
    }
    return protocolError(s.gpa, ref, "unknown or unsupported message");
}

/// A JSON frame as an exchange's gate sees it.
fn jsonFrame(m: []const u8) exchange.Frame {
    const results = [_]struct { []const u8, exchange.Result }{
        .{ "op-result", .op },
        .{ "prop-result", .prop },
        .{ "effect-result", .effect },
        .{ "trace-result", .trace },
        .{ "release-result", .release },
    };
    for (results) |r| if (std.mem.eql(u8, m, r[0])) return .{ .result = r[1] };
    return .input;
}

/// A refused frame's protocol error detail, in either layout.
pub fn refusalDetail(why: exchange.Refusal) []const u8 {
    return switch (why) {
        .kind_mismatch => "the result does not match the need",
        .result_pending => "a Pump is waiting for its result",
        .trace_pending => "a crossing is waiting for trace-result",
        .release_pending => "a Grant release is waiting for its release-result",
        .reserved_ref => "the worker ref is reserved for its result",
        .not_open => "unknown or unsupported message",
        .no_worker => "no paused worker",
        .other_group => "a paused input must address the worker's Group",
        .wrong_group => "the result must address the exchange's Group",
        .not_admitted => "a worker is waiting for its result",
    };
}

fn messageIn(m: []const u8, names: []const []const u8) bool {
    for (names) |name| if (std.mem.eql(u8, m, name)) return true;
    return false;
}

pub fn anyExchangeOpen(s: *Session) bool {
    for (s.groups.values()) |e| if (e.batch.waiting()) return true;
    return s.x.anyOpen(s.groups.values());
}

/// `drop-group`: frees a Group with no open exchange, running nothing.
fn dropGroupReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    if (!s.x.drop(s.gpa, entry)) return protocolError(s.gpa, ref, "the Group's exchange is open");
    _ = s.groups.swapRemove(entry.name);
    unbindGroup(s, entry);
    entry.destroy();
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    return finishOk(s, &o, null);
}

pub const PausedWorker = exchange.Paused(*GroupEntry);

fn pausedAdmission(s: *Session, msg: Json, ref: i64, m: []const u8, paused: PausedWorker) []u8 {
    // An inline round's Load reaches here as JSON; a worker, it is never
    // admitted.
    const input: exchange.Input = if (batch_wire.operation(m) or messageIn(m, &.{ "load", "reload", "extend", "add-library", "replace-library", "cancel-causal-work", "pump", "save", "fingerprint", "state-fingerprint", "live-runs", "inspect", "grants", "counters" }))
        .worker
    else if (messageIn(m, &.{ "deliver", "request", "broadcast", "decide", "call", "set-parent", "dispose", "hold-target", "release-target", "cancel-target", "retire-target", "stop", "cancel-run", "rewind-run", "revoke", "answer", "fail", "cancel-delivery", "cancel-correlated", "queued-inputs", "request-charge", "settle", "object", "libraries" }))
        .admitted
    else
        .other;
    switch (paused.admission(ref, groupOf(s, msg), input)) {
        .refuse => |why| return protocolError(s.gpa, ref, refusalDetail(why)),
        .refuse_worker => |entry| {
            const held = enterPaused(s, entry, paused.worker);
            defer leavePaused(s, held);
            recordWorkerRefusal(s, entry, msg, m);
            return hostError(s.gpa, ref, .reentrant_call);
        },
        .admit => |entry| {
            const held = enterPaused(s, entry, paused.worker);
            defer leavePaused(s, held);
            return dispatch(s, msg, ref, m, &.{});
        },
    }
}

/// What admission during a paused worker changes, to restore after it.
const Paused = struct { entry: *GroupEntry, pause: machine.Group.CallbackPause };

/// A WASM export has returned, but its Host callback has not. Admission
/// must use the same control queue and Trace hold as native callbacks.
pub fn enterPaused(s: *Session, entry: *GroupEntry, worker: exchange.Worker) Paused {
    const pause = entry.group.group.enterCallbackPause(.{
        .pumping = worker == .pump,
        .inline_admitting = s.inline_active,
    });
    s.admitting = true;
    return .{ .entry = entry, .pause = pause };
}

pub fn leavePaused(s: *Session, held: Paused) void {
    s.admitting = false;
    held.entry.group.group.leaveCallbackPause(held.pause);
}

fn recordWorkerRefusal(s: *Session, entry: *GroupEntry, msg: Json, m: []const u8) void {
    const g = &entry.group.group;
    if (std.mem.eql(u8, m, "cancel-causal-work")) {
        const xs = field(msg, "ids") orelse return;
        if (xs != .array) return;
        const ids = s.gpa.alloc([]const u8, xs.array.items.len) catch return;
        defer s.gpa.free(ids);
        for (xs.array.items, ids) |v, *slot| slot.* = asText(v) orelse return;
        g.traceCausal(ids);
        g.write("refused code=\"reentrant call\"\n", .{});
        return;
    }

    if (std.mem.eql(u8, m, "pump")) {
        const now = model.dates.parseInstant(asText(field(msg, "now")) orelse return) catch return;
        g.refuseWorker(.{ .pump = .{ .now = now, .slice = asInt(field(msg, "fuelSlice")) orelse 0, .cap = asInt(field(msg, "fuelCap")) orelse 0 } });
    } else if (std.mem.eql(u8, m, "load")) {
        refuseLoad(entry, envelope_codec.fromJson(envelope.Load, msg));
    } else if (std.mem.eql(u8, m, "inspect")) {
        g.refuseWorker(.inspect);
    } else if (std.mem.eql(u8, m, "counters")) {
        g.refuseWorker(.{ .counters = asText(field(msg, "script")) orelse return });
    } else if (std.mem.eql(u8, m, "reload") or std.mem.eql(u8, m, "extend")) {
        const script = g.script(asText(field(msg, "script")) orelse return) orelse return;
        const source = asText(field(msg, "source")) orelse return;
        if (std.mem.eql(u8, m, "extend")) {
            g.refuseWorker(.{ .extend = .{ .script = script, .source = source } });
        } else {
            const carry = carryOf(field(msg, "carry")) orelse return;
            g.refuseWorker(.{ .reload = .{ .script = script, .source = source, .carry = carry == .carry_variables, .keep_mailbox = asBool(field(msg, "keepMailbox")) orelse false } });
        }
    } else if (std.mem.eql(u8, m, "add-library") or std.mem.eql(u8, m, "replace-library")) {
        const library = libraryOf(s, field(msg, "identity") orelse return) orelse return;
        if (std.mem.eql(u8, m, "add-library")) {
            g.refuseWorker(.{ .add_library = library });
        } else {
            const carry = carryOf(field(msg, "carry")) orelse return;
            g.refuseWorker(.{ .replace_library = .{ .library = library, .carry = carry == .carry_variables, .keep_mailbox = asBool(field(msg, "keepMailbox")) orelse false } });
        }
    }
}

/// A Load as its gate sees it, from either layout: the Group it names, the
/// binding's worker refusal, and its typed record, which a JSON frame
/// lacking a required field has not, so it is refused as `invalid value`
/// once the gate admits it.
pub const LoadFrame = struct { group: ?[]const u8, refuse_worker: bool, load: ?envelope.Load };

/// As handleMessage, for a worker Load of either layout.
pub fn handleLoad(s: *Session, ref: i64, f: LoadFrame) []u8 {
    s.active_ref = ref;
    const entry = if (f.group) |name| s.groupNamed(name) else null;
    if (entry) |e| if (e.batch.active != null) return hostError(s.gpa, ref, if (e.batch.waiting()) .reentrant_call else .reload_busy);
    if (s.group_exchanges and s.restoring == null) {
        // A Load naming no Group, or one not made yet, waits on no exchange.
        if (entry) |e| s.x.load(e) else return loadReply(s, ref, f.load);
    }
    if (s.restoring != null) return protocolError(s.gpa, ref, "a restore is waiting for its resolve-result");
    switch (s.x.gate(ref, .input, entry)) {
        .dispatch => {},
        .admit => |worker_ref| {
            const paused = s.x.paused(worker_ref);
            return switch (paused.admission(ref, entry, .worker)) {
                .refuse => |why| protocolError(s.gpa, ref, refusalDetail(why)),
                .refuse_worker => |e| refused: {
                    const held = enterPaused(s, e, paused.worker);
                    defer leavePaused(s, held);
                    refuseLoad(e, f.load);
                    break :refused hostError(s.gpa, ref, .reentrant_call);
                },
                .admit => |e| admitted: {
                    const held = enterPaused(s, e, paused.worker);
                    defer leavePaused(s, held);
                    break :admitted loadReply(s, ref, f.load);
                },
            };
        },
        .refuse => |why| return protocolError(s.gpa, ref, refusalDetail(why)),
        .result, .trace_result, .release_result => unreachable,
    }
    // The binding may have refused a worker while this export was still
    // running, then reached this boundary before servicing its queued frame.
    if (s.inline_inputs and f.refuse_worker) {
        refuseLoad(entry orelse return hostError(s.gpa, ref, .invalid_value), f.load);
        return hostError(s.gpa, ref, .reentrant_call);
    }
    return loadReply(s, ref, f.load);
}

fn refuseLoad(entry: *GroupEntry, load: ?envelope.Load) void {
    const ld = load orelse return;
    entry.group.group.refuseWorker(.{ .load = .{ .name = ld.name, .source = ld.source } });
}

/// `cancel-correlated`: cancels a combined input by its token, exactly as
/// `cancel-delivery` cancels its delivery.
fn cancelCorrelatedReply(s: *Session, msg: Json, ref: i64) []u8 {
    const entry = groupOf(s, msg) orelse return hostError(s.gpa, ref, .invalid_value);
    const token = asU64(field(msg, "token")) orelse return protocolError(s.gpa, ref, "a token is a positive integer");
    const i = bindingOf(s, token) orelse return protocolError(s.gpa, ref, "an unknown or retired token");
    const b = s.bindings.items[i];
    if (b.entry != entry) return protocolError(s.gpa, ref, "the token belongs to another Group");
    var ack = batch_wire.Completion.init(s, entry, ref) catch return oomReply();
    defer ack.deinit();
    const code = Direct.cancelDelivery(entry.group, b.delivery.ptr, b.delivery.len);
    if (code != .ok) return hostError(s.gpa, ref, code);
    if (ack.take()) |reply| return reply;
    var o = Out.init(s.gpa);
    defer o.deinit();
    beginOk(&o, ref) catch return oomReply();
    return finishOk(s, &o, entry);
}

fn entryLoadError(s: *Session, ref: i64, entry: *GroupEntry) []u8 {
    if (entry.inline_trace) |*t| if (entry.traced) {
        defer {
            for (t.diagnostics.items) |line| s.gpa.free(line);
            t.diagnostics.clearRetainingCapacity();
        }
        return loadError(s.gpa, ref, t.diagnostics.items, &entry.group.group);
    };
    return loadError(s.gpa, ref, entry.pending_trace.items, &entry.group.group);
}

/// Streaming Trace writer used only by inline-inputs-v1. It calls the Host
/// after a complete record, while its producing stack is still alive.
const InlineTrace = struct {
    writer: std.Io.Writer = .{ .buffer = &.{}, .vtable = &.{ .drain = drain } },
    session: *Session,
    entry: *GroupEntry,
    bytes: std.ArrayList(u8) = .empty,
    diagnostics: std.ArrayList([]u8) = .empty,

    fn append(t: *InlineTrace, bytes: []const u8) std.Io.Writer.Error!void {
        var rest = bytes;
        while (std.mem.indexOfScalar(u8, rest, '\n')) |end| {
            t.bytes.appendSlice(t.entry.gpa, rest[0..end]) catch return error.WriteFailed;
            const line = t.bytes.toOwnedSlice(t.entry.gpa) catch return error.WriteFailed;
            defer t.entry.gpa.free(line);
            rest = rest[end + 1 ..];
            if (std.mem.startsWith(u8, line, "diag ")) {
                const own = t.entry.gpa.dupe(u8, line) catch return error.WriteFailed;
                t.diagnostics.append(t.entry.gpa, own) catch {
                    t.entry.gpa.free(own);
                    return error.WriteFailed;
                };
            }
            if (t.session.inline_active and t.entry.group.group.delaysRecords()) {
                const own = t.entry.gpa.dupe(u8, line) catch return error.WriteFailed;
                t.entry.group.group.delayRecord(own) catch {
                    t.entry.gpa.free(own);
                    return error.WriteFailed;
                };
            } else if (t.session.inline_active) {
                const own = t.entry.gpa.dupe(u8, line) catch return error.WriteFailed;
                t.entry.pending_trace.append(t.entry.gpa, own) catch {
                    t.entry.gpa.free(own);
                    return error.WriteFailed;
                };
            } else {
                var event = Out.init(t.entry.gpa);
                defer event.deinit();
                event.raw("{\"trace\":[") catch return error.WriteFailed;
                event.text(line) catch return error.WriteFailed;
                event.raw("]}") catch return error.WriteFailed;
                inlineRound(t.session, t.entry, event.buf.written());
            }
        }
        t.bytes.appendSlice(t.entry.gpa, rest) catch return error.WriteFailed;
    }

    fn drain(w: *std.Io.Writer, data: []const []const u8, splat: usize) std.Io.Writer.Error!usize {
        const t: *InlineTrace = @alignCast(@fieldParentPtr("writer", w));
        var n: usize = 0;
        for (data[0 .. data.len - 1]) |bytes| {
            try t.append(bytes);
            n += bytes.len;
        }
        const last = data[data.len - 1];
        for (0..splat) |_| try t.append(last);
        return n + last.len * splat;
    }
};

fn inlinePoll(context: ?*anyopaque) void {
    const t: *InlineTrace = @ptrCast(@alignCast(context.?));
    if (!t.session.inline_active) inlineRound(t.session, t.entry, "{\"poll\":true}");
}

/// Admission executes here, on the original guest stack, never by reentering
/// talk_send. The producing worker cannot advance until the sink acknowledges.
fn inlineRound(s: *Session, entry: *GroupEntry, event: []const u8) void {
    const io = s.inline_io orelse return;
    s.inline_active = true;
    defer s.inline_active = false;
    const owned = s.gpa.dupe(u8, event) catch return;
    const observed = withAbandoned(s, entry, owned, .outer);
    defer freeReply(s.gpa, observed);
    var incoming = io(observed) orelse return;
    while (true) {
        // Most rounds are idle polls, which the Host answers `null`.
        if (std.mem.eql(u8, incoming, "null")) return;
        const parsed = std.json.parseFromSlice(Json, s.gpa, incoming, .{ .allocate = .alloc_always, .parse_numbers = false, .max_value_len = incoming.len }) catch @trap();
        defer parsed.deinit();
        if (parsed.value == .null) return;
        const msg = parsed.value;
        const ref = asInt(field(msg, "ref")) orelse @trap();
        const m = asText(field(msg, "m")) orelse @trap();
        // Admission joins the producing worker, whichever exchange is open.
        const producing: PausedWorker = .{ .ref = s.active_ref, .entry = entry, .worker = if (entry.group.group.isPumping()) .pump else .work };
        const reading = std.mem.eql(u8, m, "live-runs");
        const admitted = if (reading and !s.live_runs) protocolError(s.gpa, ref, "unsupported feature") else pausedAdmission(s, msg, ref, m, producing);
        const reply = if (reading) admitted else withTrace(s, entry, admitted);
        defer freeReply(s.gpa, reply);
        var out = Out.init(s.gpa);
        defer out.deinit();
        out.raw("{\"reply\":") catch return;
        out.raw(reply) catch return;
        out.raw("}") catch return;
        incoming = io(out.buf.written()) orelse return;
    }
}

test {
    _ = @import("message/message_test.zig");
    _ = @import("message/batch_releases.zig");
    _ = @import("message/batch_decision.zig");
}
