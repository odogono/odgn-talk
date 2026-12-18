//! Binary Request/Pump (#1245) and binary callback (#1311) exchange handlers
//! for the Message Layer (`message.zig`).
const std = @import("std");
const model = @import("../value.zig");
const display = @import("../display.zig");
const machine = @import("../machine/machine.zig");
const caps = machine.capabilities;
const objects = machine.objects;
const talk = @import("../talk.zig");
const binary_value = @import("../binary_value.zig");
const rp = @import("../request_pump.zig");
const exchange = @import("../exchange.zig");
const need_codec = @import("../need.zig");
const envelope = @import("../generated/envelope.zig");
const envelope_codec = @import("../envelope_codec.zig");

pub fn bind(comptime msg_mod: type) type {
    return struct {
        const Allocator = std.mem.Allocator;
        const Value = model.Value;
        const Direct = talk.direct;
        const Session = msg_mod.Session;
        const GroupEntry = msg_mod.GroupEntry;
        const Admission = msg_mod.Admission;
        const Admitted = msg_mod.Admitted;
        const Target = msg_mod.Target;
        const Override = msg_mod.Override;
        const PausedWorker = msg_mod.PausedWorker;
        const Release = msg_mod.Release;
        const BinFields = msg_mod.BinFields;
        const admit = msg_mod.admit;
        const anyExchangeOpen = msg_mod.anyExchangeOpen;
        const createGroup = msg_mod.createGroup;
        const decodeError = msg_mod.decodeError;
        const enterPaused = msg_mod.enterPaused;
        const freeTrace = msg_mod.freeTrace;
        const functionToken = msg_mod.functionToken;
        const handleLoad = msg_mod.handleLoad;
        const holdForReleases = msg_mod.holdForReleases;
        const hostError = msg_mod.hostError;
        const leavePaused = msg_mod.leavePaused;
        const objectOf = msg_mod.objectOf;
        const oomReply = msg_mod.oomReply;
        const protocolError = msg_mod.protocolError;
        const refusalDetail = msg_mod.refusalDetail;
        const releaseNeed = msg_mod.releaseNeed;
        const reportFields = msg_mod.reportFields;
        const reportKind = msg_mod.reportKind;
        const resolverOf = msg_mod.resolverOf;
        const resultError = msg_mod.resultError;
        const resumeResult = msg_mod.resumeResult;
        const runPump = msg_mod.runPump;
        const takeTrace = msg_mod.takeTrace;
        const withTrace = msg_mod.withTrace;

        /// A binary exchange; a combined one's delivery and token, which its
        /// final reply carries and then retires.
        pub const BinExchange = struct {
            delivery: ?[]u8 = null,
            token: u64 = 0,

            /// Frees its delivery; the Session's binding of its token stays.
            pub fn deinit(b: *BinExchange, gpa: Allocator) void {
                if (b.delivery) |d| gpa.free(d);
            }
        };

        /// A binary final Pump reply's parts, assembled with its abandonment
        /// notices only when it is sent. `ok` is the completion's state … gone
        /// items.
        pub const BinFinal = struct {
            ok: ?[]u8 = null,
            err: ?[]u8 = null,
            trace: ?[]u8 = null,

            pub fn deinit(f: *BinFinal, gpa: Allocator) void {
                for ([_]?[]u8{ f.ok, f.err, f.trace }) |b| if (b) |x| gpa.free(x);
                f.* = .{};
            }
        };

        /// A combined exchange's token, bound to its admitted delivery.
        pub const Binding = struct { token: u64, entry: *GroupEntry, delivery: []u8 };

        pub fn bindingOf(s: *Session, token: u64) ?usize {
            for (s.bindings.items, 0..) |b, i| if (b.token == token) return i;
            return null;
        }

        /// Forgets a Group's bindings when the Group is dropped.
        pub fn unbindGroup(s: *Session, entry: *GroupEntry) void {
            var i: usize = 0;
            while (i < s.bindings.items.len) {
                if (s.bindings.items[i].entry == entry) {
                    s.gpa.free(s.bindings.orderedRemove(i).delivery);
                } else i += 1;
            }
        }

        /// Ends the loaded binary exchange, retiring its token.
        pub fn endBinary(s: *Session) void {
            const b = s.x.bin orelse return;
            s.x.bin = null;
            if (b.token != 0) if (bindingOf(s, b.token)) |i| s.gpa.free(s.bindings.orderedRemove(i).delivery);
            if (b.delivery) |d| s.gpa.free(d);
        }

        fn binOptions(s: *Session, core_errors: bool) binary_value.EncodeOptions {
            return .{ .functions = .{ .context = s, .payload = functionPayload }, .core_errors = core_errors, .function_metadata = s.function_metadata };
        }

        /// The binary Function payload: home, display and token, then under
        /// `function-metadata-v1` name, arity and the raw source identity.
        fn functionPayload(context: ?*anyopaque, a: Allocator, v: *const Value) anyerror!*Value {
            const s: *Session = @ptrCast(@alignCast(context.?));
            const t = functionToken(s, v) catch |e| return if (e == error.OutOfMemory) error.OutOfMemory else error.InvalidValue;
            defer s.gpa.free(t.token);
            const f = v.data.function;
            var items: [7]*Value = undefined;
            var n: usize = 0;
            defer for (items[0..n]) |x| x.release();
            items[n] = try model.text(a, f.home);
            n += 1;
            items[n] = try model.text(a, f.display);
            n += 1;
            items[n] = try model.text(a, t.token);
            n += 1;
            if (s.function_metadata) {
                const code = t.entry.group.group.functions.items[t.index];
                items[n] = if (code.name.len == 0) try model.scalar(a, .nothing) else try model.text(a, code.name);
                n += 1;
                items[n] = try model.scalar(a, .{ .number = model.Decimal.fromInt(code.required) });
                n += 1;
                items[n] = try model.scalar(a, .{ .number = model.Decimal.fromInt(code.total) });
                n += 1;
                items[n] = try model.bytes(a, &code.unit);
                n += 1;
            }
            return model.list(a, items[0..n]);
        }

        /// A Value a reply can't encode is Nothing, as JSON's is `null`.
        pub fn binValue(w: *rp.Writer, s: *Session, v: *const Value, core_errors: bool) Allocator.Error!void {
            w.value(v, binOptions(s, core_errors)) catch |e| switch (e) {
                error.InvalidValue => try w.nothing(),
                error.OutOfMemory => return error.OutOfMemory,
            };
        }

        /// One Report: its report tag and positional list. Nested records keep
        /// their ordinary map shapes.
        pub fn binReport(w: *rp.Writer, s: *Session, report: machine.report.Report, climbed: bool) Allocator.Error!void {
            const kind = reportKind(report);
            try w.byte(@backingInt(kind));
            try w.begin(rp.fields(kind), true);
            try reportFields(BinFields{ .w = w, .s = s }, report, climbed);
            try w.end();
        }

        /// An ordinary error object: `kind`, and a host error's `code` and `detail`.
        fn binError(w: *rp.Writer, code: talk.HostErrorCode) Allocator.Error!void {
            try w.begin(&.{}, false);
            try w.key("kind");
            if (code == .err_mailbox_full) {
                try w.ptext("mailbox full");
            } else {
                const name = talk.hostCodeName(code);
                try w.ptext("host error");
                try w.key("code");
                try w.ptext(name);
                try w.key("detail");
                try w.ptext(name);
            }
            try w.end();
        }

        pub fn binTrace(w: *rp.Writer, lines: []const []const u8) Allocator.Error!void {
            try w.ptexts(lines);
        }

        /// The Trace an error reply carries: only to an opted-in Host, as JSON's.
        fn errorTrace(s: *Session, entry: ?*GroupEntry) Allocator.Error!?[]u8 {
            const e = entry orelse return null;
            if (!s.crossing_trace) return null;
            e.group.flush();
            if (!e.traced or e.pending_trace.items.len == 0) return null;
            var w = rp.Writer.init(s.gpa);
            defer w.deinit();
            try binTrace(&w, e.pending_trace.items);
            const out = try w.finish();
            freeTrace(s.gpa, takeTrace(e));
            return out;
        }

        /// The Trace a successful reply carries, taken as finishOk takes it.
        fn okTrace(s: *Session, entry: *GroupEntry) Allocator.Error!?[]u8 {
            if (s.admitting) return null;
            entry.group.flush();
            const lines = takeTrace(entry);
            defer freeTrace(s.gpa, lines);
            if (!entry.traced or lines.len == 0) return null;
            var w = rp.Writer.init(s.gpa);
            defer w.deinit();
            try binTrace(&w, lines);
            return try w.finish();
        }

        /// An admission reply, `81`.
        fn binAdmission(s: *Session, ref: i64, entry: ?*GroupEntry, admitted: Admitted) []u8 {
            return binAdmissionOrError(s, ref, entry, admitted) catch oomReply();
        }

        fn binAdmissionOrError(s: *Session, ref: i64, entry: ?*GroupEntry, admitted: Admitted) Allocator.Error![]u8 {
            const trace = switch (admitted) {
                .id => try okTrace(s, entry.?),
                .code => try errorTrace(s, entry),
            };
            defer if (trace) |t| s.gpa.free(t);
            var w = rp.Writer.init(s.gpa);
            defer w.deinit();
            try w.header();
            try w.byte(@backingInt(rp.Message.admission));
            try w.begin(rp.fields(rp.Message.admission), true);
            try w.key("ref");
            try w.int(ref);
            switch (admitted) {
                .id => |id| {
                    const text = if (id.data) |d| d[0..id.len] else "";
                    try w.key("delivery");
                    try w.ptext(text);
                },
                .code => |code| {
                    try w.key("err");
                    try binError(&w, code);
                },
            }
            if (trace) |t| {
                try w.key("trace");
                try w.raw(t);
            }
            try w.end();
            return w.finish();
        }

        /// The Pump outcome a final reply carries, as pumpOk and finishOk write it.
        pub fn binaryPumpOk(s: *Session, entry: *GroupEntry) Allocator.Error!BinFinal {
            const mg = &entry.group.group;
            // Stale Function Value calls rejected `function gone` with no report.
            var gone = rp.Writer.init(s.gpa);
            defer gone.deinit();
            {
                const ids = mg.goneCalls();
                defer mg.clearGoneCalls();
                if (entry.gone) {
                    try gone.list(ids.len);
                    var buf: [24]u8 = undefined;
                    for (ids) |id| try gone.ptext(std.fmt.bufPrint(&buf, "d{d}", .{id}) catch unreachable);
                }
            }
            var w = rp.Writer.init(s.gpa);
            defer w.deinit();
            // A one-Run Pump's reply is about 170 bytes; growing to it costs more
            // than the bytes.
            try w.out.ensureTotalCapacityPrecise(s.gpa, 256);
            try w.ptext(if (mg.stoppedState()) "stopped" else if (mg.rewound) "rewound" else if (mg.sliced) "sliced" else "idle");
            if (mg.nextInstant()) |at| {
                try w.instant(at);
            } else try w.nothing();
            try w.int(mg.pump_fuel);
            // The accounting tail first, as the JSON reply writes it.
            var held = s.takePumpReports(entry);
            defer held.deinit();
            try w.list(held.list.items.len);
            for (held.list.items) |r| try binReport(&w, s, r, entry.climb);
            if (entry.gone) {
                try w.raw(gone.out.items);
            } else try w.nothing();
            var fin: BinFinal = .{};
            errdefer fin.deinit(s.gpa);
            fin.trace = try okTrace(s, entry);
            fin.ok = try w.finish();
            return fin;
        }

        /// A final reply that is the Pump's refusal, whether it never started or
        /// an admitted combined input stays queued.
        pub fn pumpFailure(s: *Session, ref: i64, entry: *GroupEntry, code: talk.HostErrorCode) []u8 {
            if (s.x.bin == null) return holdForReleases(s, ref, entry, hostError(s.gpa, ref, code), .outer);
            var fin: BinFinal = .{};
            var w = rp.Writer.init(s.gpa);
            defer w.deinit();
            binError(&w, code) catch return oomReply();
            fin.err = w.finish() catch return oomReply();
            fin.trace = errorTrace(s, entry) catch {
                fin.deinit(s.gpa);
                return oomReply();
            };
            return holdBinary(s, ref, entry, fin);
        }

        /// As holdForReleases: Grant releases go before the final reply.
        pub fn holdBinary(s: *Session, ref: i64, entry: *GroupEntry, fin: BinFinal) []u8 {
            if (!s.x.hold(ref, .{ .frame = &.{}, .entry = entry, .fields = .ok, .bin = fin })) return emitFinal(s, entry, ref, fin, true);
            return releaseNeed(s, ref);
        }

        /// Sends a binary exchange's final reply, `82`. It ends the exchange and
        /// retires its token.
        pub fn emitFinal(s: *Session, entry: *GroupEntry, ref: i64, fin_in: BinFinal, abandoned: bool) []u8 {
            var fin = fin_in;
            defer fin.deinit(s.gpa);
            const reply = finalFrame(s, entry, ref, &fin, abandoned) catch return oomReply();
            if (abandoned) entry.forgetAbandoned();
            endBinary(s);
            return reply;
        }

        fn finalFrame(s: *Session, entry: ?*GroupEntry, ref: i64, fin: *const BinFinal, abandoned: bool) Allocator.Error![]u8 {
            const b = s.x.bin.?;
            var w = rp.Writer.init(s.gpa);
            defer w.deinit();
            try w.out.ensureTotalCapacityPrecise(s.gpa, 64 + if (fin.ok) |ok| ok.len else 0);
            try w.header();
            try w.byte(@backingInt(rp.Message.completion));
            try w.begin(rp.fields(rp.Message.completion), true);
            try w.key("ref");
            try w.int(ref);
            if (b.delivery) |d| {
                try w.key("delivery");
                try w.ptext(d);
            }
            if (b.token != 0) {
                try w.key("token");
                try w.int(b.token);
            }
            if (fin.ok) |ok| try w.fieldsRaw("state", 5, ok);
            if (fin.err) |e| {
                try w.key("err");
                try w.raw(e);
            }
            if (abandoned) {
                var ids: std.ArrayList([]const u8) = .empty;
                defer ids.deinit(s.gpa);
                try entry.?.abandonedIds(&ids);
                try w.key("abandoned");
                try w.ptexts(ids.items);
                if (s.crossing_trace) {
                    ids.clearRetainingCapacity();
                    try entry.?.settledIds(&ids);
                    try w.key("settled");
                    try w.ptexts(ids.items);
                }
            }
            if (fin.trace) |t| {
                try w.key("trace");
                try w.raw(t);
            }
            try w.end();
            return w.finish();
        }

        /// A binary input, validated whole before anything executes.
        const BinInput = struct {
            m: rp.Message,
            ref: i64,
            entry: *GroupEntry,
            token: u64 = 0,
            target: Target = .all,
            name: []const u8 = "",
            args: []*Value = &.{},
            function: ?*Value = null,
            limits: Override = .none,
            now: model.dates.Instant = .{ .seconds = 0, .micros = 0 },
            slice: u64 = 0,
            cap: u64 = 0,
            /// A combined input's Pump inputs it can't use: admitted, its Pump is
            /// then refused, as an ordinary Pump with them would be.
            pump_refusal: ?talk.HostErrorCode = null,
            /// A `settle-pump`'s settlements, applied in order before its Pump.
            settlements: []Settlement = &.{},

            /// What an admitting input asks for; a combined input admits as its
            /// Request or call does.
            fn admission(in: *const BinInput) Admission {
                const how: @FieldType(Admission, "how") = switch (in.m) {
                    .request, .request_pump => .{ .queued = .request },
                    .deliver => .{ .queued = .deliver },
                    .broadcast => .{ .queued = .broadcast },
                    .decide => .{ .queued = .decide },
                    .call, .call_pump => .{ .call = in.function.? },
                    else => unreachable,
                };
                return .{ .how = how, .target = if (in.m == .broadcast) .all else in.target, .name = in.name, .args = in.args, .limits = in.limits };
            }

            fn deinit(in: *BinInput, gpa: Allocator) void {
                for (in.args) |v| v.release();
                gpa.free(in.args);
                if (in.function) |f| f.release();
                releaseSettlements(gpa, in.settlements);
            }
        };

        /// A queued `answer` or `fail`, as its JSON input would carry it.
        const Settlement = struct {
            call: []const u8,
            group: *machine.Group,
            fail: bool,
            /// The answer, or the failure's Data.
            value: ?*Value,
            fuel: i64,
            /// A failure's code; none fails the call as broken.
            code: ?[]const u8,
            message: ?[]const u8,
        };

        fn releaseSettlements(gpa: Allocator, settlements: []Settlement) void {
            for (settlements) |st| if (st.value) |v| v.release();
            gpa.free(settlements);
        }

        const BinRead = union(enum) { input: BinInput, reply: []u8 };

        /// A refusal before execution, in the reply format of the input's exchange.
        fn binRefusal(s: *Session, m: rp.Message, ref: i64, entry: ?*GroupEntry, code: talk.HostErrorCode) []u8 {
            if (m != .pump and m != .settle_pump) return binAdmission(s, ref, entry, .{ .code = code });
            const saved = s.x.bin;
            s.x.bin = .{};
            defer s.x.bin = saved;
            var fin: BinFinal = .{};
            var w = rp.Writer.init(s.gpa);
            defer w.deinit();
            binError(&w, code) catch return oomReply();
            fin.err = w.finish() catch return oomReply();
            fin.trace = errorTrace(s, entry) catch {
                fin.deinit(s.gpa);
                return oomReply();
            };
            defer fin.deinit(s.gpa);
            return finalFrame(s, entry, ref, &fin, false) catch oomReply();
        }

        pub fn handleBinary(s: *Session, frame: []const u8) []u8 {
            if (!std.mem.startsWith(u8, frame, rp.prefix)) return protocolError(s.gpa, 0, "unknown binary frame version");
            if (s.callbacks and frame.len > rp.prefix.len + 1 and frame[rp.prefix.len] == rp.layout_fields) {
                if (rp.Callback.result(frame[rp.prefix.len + 1])) |c| return handleCallbackResult(s, c, frame[rp.prefix.len + 2 ..]);
            }
            if (frame.len > rp.prefix.len + 1 and frame[rp.prefix.len] == rp.layout_fields and frame[rp.prefix.len + 1] == @backingInt(rp.Message.load)) {
                if (!s.load_fields) return protocolError(s.gpa, 0, "load-fields-v1 was not negotiated");
                return handleBinaryLoad(s, frame[rp.prefix.len + 2 ..]);
            }
            if (!s.request_pump) return protocolError(s.gpa, 0, "binary frames were not negotiated");
            if (frame.len < rp.prefix.len + 1 or frame[rp.prefix.len] != rp.layout_fields) return protocolError(s.gpa, 0, "the binary layout was not negotiated");
            var in = switch (readBinary(s, frame[rp.prefix.len + 1 ..])) {
                .input => |in| in,
                .reply => |reply| return reply,
            };
            defer in.deinit(s.gpa);
            s.active_ref = in.ref;
            const ref = in.ref;
            if (s.group_exchanges and s.restoring == null) s.x.load(in.entry);
            if (s.restoring != null) return protocolError(s.gpa, ref, "a restore is waiting for its resolve-result");
            return switch (s.x.gate(ref, .input, null)) {
                .dispatch => binaryDispatch(s, &in),
                .admit => |worker_ref| binaryPaused(s, &in, s.x.paused(worker_ref)),
                .refuse, .result, .trace_result, .release_result => unreachable,
            };
        }

        fn handleBinaryLoad(s: *Session, payload: []const u8) []u8 {
            var arena = std.heap.ArenaAllocator.init(s.gpa);
            defer arena.deinit();
            const a = arena.allocator();
            var ref: i64 = 0;
            const ld = envelope_codec.fromFields(envelope.Load, .load, a, payload, &ref) catch |err| return switch (err) {
                error.OutOfMemory => oomReply(),
                error.Malformed => protocolError(s.gpa, ref, "malformed Load frame"),
                error.Trailing => protocolError(s.gpa, ref, "bytes after the Load frame"),
                error.NoInt => protocolError(s.gpa, ref, "no ref"),
                error.MissingText => protocolError(s.gpa, ref, "missing Load text"),
                error.NotProtocolText => protocolError(s.gpa, ref, "Load text requires protocol text"),
                error.BadItem => protocolError(s.gpa, ref, "malformed Load metadata"),
            };
            s.active_ref = ref;
            if (ld.newGroup) |init| {
                if (s.restoring != null) return protocolError(s.gpa, ref, "a restore is waiting for its resolve-result");
                if (!s.group_exchanges and anyExchangeOpen(s)) return protocolError(s.gpa, ref, "a Group's exchange is open");
                if (init != .object) return hostError(s.gpa, ref, .invalid_value);
                var options = init;
                options.object.put(a, "group", .{ .string = ld.group }) catch return oomReply();
                const code = createGroup(s, options);
                if (code != .ok) return hostError(s.gpa, ref, code);
            }
            const reply = handleLoad(s, ref, .{ .group = ld.group, .refuse_worker = ld.refuseWorker orelse false, .load = ld });
            if (!s.crossing_trace or !s.reply_error) return reply;
            return withTrace(s, s.groupNamed(ld.group) orelse return reply, reply);
        }

        /// As pausedAdmission: inputs join the paused worker's queue; another
        /// worker, combined ones included, is refused before admission.
        fn binaryPaused(s: *Session, in: *BinInput, paused: PausedWorker) []u8 {
            switch (paused.admission(in.ref, in.entry, if (in.m.pumps()) .worker else .admitted)) {
                .refuse => |why| return protocolError(s.gpa, in.ref, refusalDetail(why)),
                .refuse_worker => |entry| {
                    const held = enterPaused(s, entry, paused.worker);
                    defer leavePaused(s, held);
                    entry.group.group.refuseWorker(.{ .pump = .{ .now = in.now, .slice = @intCast(@min(in.slice, std.math.maxInt(i64))), .cap = @intCast(@min(in.cap, std.math.maxInt(i64))) } });
                    return binRefusal(s, in.m, in.ref, entry, .reentrant_call);
                },
                .admit => |entry| {
                    const held = enterPaused(s, entry, paused.worker);
                    defer leavePaused(s, held);
                    return binaryDispatch(s, in);
                },
            }
        }

        fn binaryDispatch(s: *Session, in: *BinInput) []u8 {
            const entry = in.entry;
            switch (in.m) {
                .request, .deliver, .broadcast, .decide, .call => return binAdmissionOwned(s, in.ref, entry, admit(entry, in.admission())),
                .pump, .settle_pump => {
                    const code = applySettlements(in.settlements);
                    if (code != .ok) return binRefusal(s, in.m, in.ref, entry, code);
                    endBinary(s);
                    s.x.bin = .{};
                    return runPump(s, in.ref, entry, .start, in.now, in.slice, in.cap);
                },
                .request_pump, .call_pump => {
                    if (bindingOf(s, in.token) != null) return protocolError(s.gpa, in.ref, "the token is already bound");
                    const admitted = admit(entry, in.admission());
                    var id = switch (admitted) {
                        .id => |id| id,
                        .code => return binAdmission(s, in.ref, entry, admitted),
                    };
                    defer Direct.ownedBytesRelease(&id);
                    const text = if (id.data) |d| d[0..id.len] else "";
                    // Bind before anything runs or reaches a callback.
                    const delivery = s.gpa.dupe(u8, text) catch return oomReply();
                    const bound = s.gpa.dupe(u8, text) catch {
                        s.gpa.free(delivery);
                        return oomReply();
                    };
                    s.bindings.append(s.gpa, .{ .token = in.token, .entry = entry, .delivery = bound }) catch {
                        s.gpa.free(delivery);
                        s.gpa.free(bound);
                        return oomReply();
                    };
                    endBinary(s);
                    s.x.bin = .{ .delivery = delivery, .token = in.token };
                    if (in.pump_refusal) |code| return pumpFailure(s, in.ref, entry, code);
                    return runPump(s, in.ref, entry, .start, in.now, in.slice, in.cap);
                },
                .load, .admission, .completion => unreachable,
            }
        }

        fn binAdmissionOwned(s: *Session, ref: i64, entry: *GroupEntry, admitted: Admitted) []u8 {
            var a = admitted;
            defer if (a == .id) Direct.ownedBytesRelease(&a.id);
            return binAdmission(s, ref, entry, a);
        }

        /// Reads and validates a whole binary input. A malformed envelope is a
        /// JSON protocol error; a well-formed input refused before execution gets
        /// its exchange's binary reply.
        fn readBinary(s: *Session, payload: []const u8) BinRead {
            var spans: [12]?[]const u8 = undefined;
            var r: rp.Reader = .{ .data = payload };
            const message_tag = r.byte() catch return .{ .reply = protocolError(s.gpa, 0, "malformed binary frame") };
            const m = std.enums.fromInt(rp.Message, message_tag) orelse return .{ .reply = protocolError(s.gpa, 0, "unknown binary message") };
            if (m == .load or m == .admission or m == .completion) return .{ .reply = protocolError(s.gpa, 0, "unknown binary message") };
            r.record(rp.fields(m), true, spans[0..rp.fields(m).len]) catch return .{ .reply = protocolError(s.gpa, 0, "malformed binary frame") };
            if (m == .settle_pump and !s.settlements) return .{ .reply = protocolError(s.gpa, 0, "unknown binary message") };
            if (m.queued() and !s.queue_fields) return .{ .reply = protocolError(s.gpa, 0, "unknown binary message") };
            const names = rp.fields(m);
            const Get = struct {
                names: []const []const u8,
                spans: []const ?[]const u8,
                fn get(g: @This(), k: []const u8) ?[]const u8 {
                    for (g.names, 0..) |n, i| if (std.mem.eql(u8, n, k)) return g.spans[i];
                    return null;
                }
            };
            const g: Get = .{ .names = names, .spans = spans[0..names.len] };
            if (!r.done()) return .{ .reply = protocolError(s.gpa, 0, "bytes after the frame's item") };
            const ref = (rp.intOf(g.get("ref") orelse return .{ .reply = protocolError(s.gpa, 0, "no ref") }) catch null) orelse return .{ .reply = protocolError(s.gpa, 0, "no ref") };
            const group = rp.ptextOf(g.get("group") orelse return .{ .reply = binRefusal(s, m, ref, null, .invalid_value) }) catch return malformedFrame(s, ref);
            const entry = s.groupNamed(group) orelse return .{ .reply = binRefusal(s, m, ref, null, .invalid_value) };
            if (entry.batch.active != null) return .{ .reply = binRefusal(s, m, ref, null, if (entry.batch.waiting() and m.pumps()) .reentrant_call else .reload_busy) };
            var in: BinInput = .{ .m = m, .ref = ref, .entry = entry };
            var ok = false;
            defer if (!ok) in.deinit(s.gpa);
            const refuse = struct {
                fn code(s_: *Session, in_: *const BinInput, c: talk.HostErrorCode) BinRead {
                    return .{ .reply = binRefusal(s_, in_.m, in_.ref, in_.entry, c) };
                }
            };
            if (m == .request_pump or m == .call_pump) {
                in.token = rp.uintOf(g.get("token") orelse return malformedFrame(s, ref)) catch return malformedFrame(s, ref);
                if (in.token == 0) return malformedFrame(s, ref);
            }
            // A Broadcast, or a Broadcast Decision, has no `to`; as in JSON.
            const to_all = m == .broadcast or (m == .decide and ((rp.boolOf(g.get("broadcast")) catch return malformedFrame(s, ref)) orelse false));
            if (to_all and m == .decide and g.get("to") != null) return refuse.code(s, &in, .invalid_value);
            if (m == .request or m == .request_pump or m.queued()) {
                if (!to_all) {
                    const to = g.get("to") orelse return refuse.code(s, &in, .invalid_value);
                    var t: [2]?[]const u8 = undefined;
                    var tr: rp.Reader = .{ .data = to };
                    tr.record(&.{ "script", "object" }, false, &t) catch return malformedFrame(s, ref);
                    if ((t[0] == null) == (t[1] == null)) return refuse.code(s, &in, .invalid_value);
                    if (t[0]) |span| {
                        const name = rp.ptextOf(span) catch return malformedFrame(s, ref);
                        in.target = .{ .script = Direct.groupScript(entry.group, name.ptr, name.len) orelse return refuse.code(s, &in, .invalid_value) };
                    } else {
                        const v = binary_value.decode(s.gpa, t[1].?, .{ .resolver = resolverOf(entry), .function_metadata = s.function_metadata }) catch |e| return refuse.code(s, &in, decodeError(e));
                        defer v.release();
                        if (v.data != .object) return refuse.code(s, &in, .invalid_value);
                        in.target = .{ .object = objectNamed(entry, v.data.object.kind, v.data.object.id) orelse return refuse.code(s, &in, .invalid_value) };
                    }
                }
                const message = g.get("message") orelse return refuse.code(s, &in, .invalid_value);
                var mf: [3]?[]const u8 = undefined;
                var mr: rp.Reader = .{ .data = message };
                mr.record(&.{ "name", "args", "limits" }, false, &mf) catch return malformedFrame(s, ref);
                in.name = rp.ptextOf(mf[0] orelse return refuse.code(s, &in, .invalid_value)) catch return malformedFrame(s, ref);
                if (readArgs(s, entry, mf[1], &in.args)) |code| return refuse.code(s, &in, code);
                in.limits = (overrideOfBinary(mf[2]) catch return malformedFrame(s, ref));
            } else if (m == .call or m == .call_pump) {
                const span = g.get("fn") orelse return refuse.code(s, &in, .invalid_value);
                in.function = binary_value.decode(s.gpa, span, .{ .resolver = resolverOf(entry), .function_metadata = s.function_metadata }) catch |e| return refuse.code(s, &in, decodeError(e));
                if (readArgs(s, entry, g.get("args"), &in.args)) |code| return refuse.code(s, &in, code);
                in.limits = (overrideOfBinary(g.get("limits")) catch return malformedFrame(s, ref));
            }
            if (m.pumps()) {
                if (pumpInputs(&in, g.get("now"), g.get("fuelSlice"), g.get("fuelCap"))) |code| {
                    if (m == .pump or m == .settle_pump) return refuse.code(s, &in, code);
                    in.pump_refusal = code;
                }
            }
            if (m == .settle_pump) {
                const code = readSettlements(s, entry, g.get("settlements"), &in.settlements) catch return malformedFrame(s, ref);
                if (code) |c| return refuse.code(s, &in, c);
            }
            ok = true;
            return .{ .input = in };
        }

        fn malformedFrame(s: *Session, ref: i64) BinRead {
            return .{ .reply = protocolError(s.gpa, ref, "malformed binary frame") };
        }

        /// Reads a Pump's Clock and Fuel options; the refusal code, or null.
        fn pumpInputs(in: *BinInput, now: ?[]const u8, slice: ?[]const u8, cap: ?[]const u8) ?talk.HostErrorCode {
            in.now = rp.instantOf(now orelse return .invalid_value) catch return .invalid_value;
            model.dates.validateInstant(in.now) catch return .invalid_value;
            if (slice) |x| in.slice = rp.uintOf(x) catch return .invalid_value;
            if (cap) |x| in.cap = rp.uintOf(x) catch return .invalid_value;
            return null;
        }

        /// Decodes a `settle-pump`'s settlements into `out`, every call found and
        /// Value decoded before any is applied; the refusal code, or null.
        fn readSettlements(s: *Session, entry: *GroupEntry, span: ?[]const u8, out: *[]Settlement) rp.Error!?talk.HostErrorCode {
            const given = span orelse return null;
            const items = try rp.listOf(given, s.gpa);
            defer s.gpa.free(items);
            const list = try s.gpa.alloc(Settlement, items.len);
            var made: usize = 0;
            // Releases the decoded ones, and the whole list, on any refusal.
            errdefer abandonSettlements(s.gpa, list, made);
            for (items) |item| {
                var f: [rp.settlement_fields.len]?[]const u8 = undefined;
                var r: rp.Reader = .{ .data = item };
                try r.record(rp.settlement_fields, true, &f);
                if (!r.done()) return error.Malformed;
                const id = try rp.ptextOf(f[0] orelse return error.Malformed);
                const outcome = try rp.ptextOf(f[1] orelse return error.Malformed);
                const fail = std.mem.eql(u8, outcome, "fail");
                if (!fail and !std.mem.eql(u8, outcome, "answer")) return error.Malformed;
                const fuel: i64 = if (f[3]) |x| (try rp.intOf(x)) orelse return error.Malformed else 0;
                const code = if (f[4]) |x| try rp.ptextOf(x) else null;
                const message = if (f[5]) |x| try rp.ptextOf(x) else null;
                if (fail and (f[3] != null or (code == null and (message != null or f[2] != null))) or !fail and (code != null or message != null)) return error.Malformed;
                if (fuel < 0 or fuel > 9_007_199_254_740_991) return error.Malformed;
                // Released calls are still known by id; late settlements are queued
                // and ignored at drain, just as their JSON forms are (#1322).
                if (entry.group.group.callById(id) == null and !entry.group.group.issued(id)) {
                    abandonSettlements(s.gpa, list, made);
                    return .unknown_call;
                }
                var value: ?*Value = null;
                if (f[2] != null or !fail) {
                    value = binary_value.decode(s.gpa, f[2] orelse &.{rp.tag.nothing}, .{ .resolver = resolverOf(entry), .function_metadata = s.function_metadata }) catch |e| {
                        abandonSettlements(s.gpa, list, made);
                        return decodeError(e);
                    };
                }
                list[made] = .{ .call = id, .group = &entry.group.group, .fail = fail, .value = value, .fuel = fuel, .code = code, .message = message };
                made += 1;
            }
            out.* = list;
            return null;
        }

        fn abandonSettlements(gpa: Allocator, list: []Settlement, made: usize) void {
            for (list[0..made]) |st| if (st.value) |v| v.release();
            gpa.free(list);
        }

        fn applySettlements(settlements: []const Settlement) talk.HostErrorCode {
            for (settlements) |st| {
                var call: caps.Call = .{ .id = st.call, .script = "", .grant = "", .binding = null, .now = .{ .seconds = 0, .micros = 0 }, .left = null, .group = st.group, .gpa = st.group.gpa };
                const code = if (st.fail) blk: {
                    const c = st.code orelse break :blk Direct.callFail(&call, null);
                    const failure: talk.ScriptError = .{ .code = c.ptr, .code_len = c.len, .message = if (st.message) |m| m.ptr else null, .message_len = if (st.message) |m| m.len else 0, .data = st.value };
                    break :blk Direct.callFail(&call, &failure);
                } else Direct.callAnswerWithCost(&call, st.value.?, st.fuel);
                if (code != .ok) return code;
            }
            return .ok;
        }

        /// A Host Object by kind and id, as objectOf finds one.
        fn objectNamed(entry: *GroupEntry, kind: []const u8, id: []const u8) ?*objects.Object {
            var out: ?*objects.Object = null;
            return if (Direct.objectById(entry.group, kind.ptr, kind.len, id.ptr, id.len, &out)) out else null;
        }

        /// Decodes a list of Values into `out`; the refusal code, or null.
        fn readArgs(s: *Session, entry: *GroupEntry, span: ?[]const u8, out: *[]*Value) ?talk.HostErrorCode {
            const given = span orelse return null;
            if (!rp.isList(given)) return .invalid_value;
            const items = rp.listOf(given, s.gpa) catch |e| return if (e == error.OutOfMemory) .out_of_memory else .invalid_value;
            defer s.gpa.free(items);
            const args = s.gpa.alloc(*Value, items.len) catch return .out_of_memory;
            var made: usize = 0;
            for (items, args) |item, *slot| {
                slot.* = binary_value.decode(s.gpa, item, .{ .resolver = resolverOf(entry), .function_metadata = s.function_metadata }) catch |e| {
                    for (args[0..made]) |v| v.release();
                    s.gpa.free(args);
                    return decodeError(e);
                };
                made += 1;
            }
            out.* = args;
            return null;
        }

        /// A binary `limits`: a map of integer fields, or any other item as the
        /// sentinel for an override the binding can't represent.
        fn overrideOfBinary(span: ?[]const u8) rp.Error!Override {
            const given = span orelse return .none;
            if (!rp.isMap(given)) return .{ .refused = .{} };
            const names = comptime blk: {
                var xs: [machine.override_fields.len][]const u8 = undefined;
                for (machine.override_fields, 0..) |f, i| xs[i] = f.ts;
                const out = xs;
                break :blk &out;
            };
            var fields: [names.len]?[]const u8 = undefined;
            var r: rp.Reader = .{ .data = given };
            try r.record(names, false, &fields);
            var o: talk.LimitOverride = .{};
            var refused: machine.RefusedOverride = .{};
            var bad = false;
            var any = false;
            inline for (machine.override_fields, 0..) |f, i| if (fields[i]) |x| {
                const n = rp.intOf(x) catch null;
                @field(refused, f.field) = n;
                if (n == null or n.? < 0) {
                    bad = true;
                } else {
                    @field(o, f.field) = n.?;
                    o.set |= f.bit;
                    any = true;
                }
            };
            if (bad) return .{ .refused = refused };
            return if (any) .{ .given = o } else .none;
        }

        // ------------------------------------ binary callback exchanges (#1311)

        /// Whether `reply` is a binary callback need, whose notices come last.
        pub fn isBinNeed(reply: []const u8) bool {
            return reply.len > rp.prefix.len + 1 and std.mem.startsWith(u8, reply, rp.prefix) and reply[rp.prefix.len + 1] >= @backingInt(rp.Callback.op);
        }

        /// A binary need with its abandonment notices in place of the Nothing
        /// `abandoned` and `settled` it was written with; `trace` stays last.
        pub fn binNoticed(s: *Session, entry: *GroupEntry, reply: []const u8) Allocator.Error![]u8 {
            var w = rp.Writer.init(s.gpa);
            defer w.deinit();
            try w.out.ensureTotalCapacity(s.gpa, reply.len + 16);
            try w.raw(reply[0 .. reply.len - 3]);
            var ids: std.ArrayList([]const u8) = .empty;
            defer ids.deinit(s.gpa);
            try entry.abandonedIds(&ids);
            try w.ptexts(ids.items);
            if (s.crossing_trace) {
                ids.clearRetainingCapacity();
                try entry.settledIds(&ids);
                try w.ptexts(ids.items);
            } else try w.nothing();
            try w.raw(reply[reply.len - 1 ..]);
            return w.finish();
        }

        /// The binary `need` a paused Pump gets: an op, prop or effect frame.
        pub fn binNeed(s: *Session, ref: i64) Allocator.Error![]u8 {
            const n = s.x.openNeed();
            const c: rp.Callback = switch (n.kind) {
                .op => .op,
                .prop => .prop,
                .effect => .effect,
            };
            return binNeedFrame(s, ref, c, n);
        }

        /// A binary callback `c` under `ref`, the need's fields as need.zig lists them.
        fn binNeedFrame(s: *Session, ref: i64, c: rp.Callback, n: anytype) Allocator.Error![]u8 {
            var w = rp.Writer.init(s.gpa);
            defer w.deinit();
            try w.out.ensureTotalCapacity(s.gpa, 160);
            try w.header();
            try w.byte(@backingInt(c));
            try w.begin(rp.fields(c), true);
            try w.key("ref");
            try w.int(ref);
            try need_codec.needFields(BinFields{ .w = &w, .s = s }, n);
            try w.end();
            return w.finish();
        }

        /// A binary Grant `release` need.
        pub fn binRelease(s: *Session, ref: i64, r: Release) Allocator.Error![]u8 {
            return binNeedFrame(s, ref, .release, r);
        }

        /// A binary callback result: validated whole, then gated as handleFrame
        /// gates its JSON form, and answered as that form is.
        fn handleCallbackResult(s: *Session, c: rp.Callback, payload: []const u8) []u8 {
            var spans: [7]?[]const u8 = undefined;
            const names = rp.fields(c);
            var r: rp.Reader = .{ .data = payload };
            r.record(names, true, spans[0..names.len]) catch return protocolError(s.gpa, 0, "malformed binary frame");
            if (!r.done()) return protocolError(s.gpa, 0, "bytes after the frame's item");
            const ref = (rp.intOf(spans[0] orelse return protocolError(s.gpa, 0, "no ref")) catch null) orelse return protocolError(s.gpa, 0, "no ref");
            s.active_ref = ref;
            const group = rp.ptextOf(spans[1] orelse return protocolError(s.gpa, ref, "no group")) catch return protocolError(s.gpa, ref, "malformed binary frame");
            // As in `handleMessage`: a waiting restore refuses first, and the gate
            // refuses a result naming an unknown Group as it does another Group's.
            const named = s.groupNamed(group);
            if (s.group_exchanges and s.restoring == null) if (named) |e| s.x.load(e);
            if (s.restoring != null) return protocolError(s.gpa, ref, "a restore is waiting for its resolve-result");
            const result: exchange.Result = switch (c) {
                .op_result => .op,
                .prop_result => .prop,
                .effect_result => .effect,
                .release_result => .release,
                .op, .prop, .effect, .release => unreachable,
            };
            switch (s.x.gate(ref, .{ .result = result }, named)) {
                .refuse => |why| return protocolError(s.gpa, ref, refusalDetail(why)),
                .release_result, .result => {},
                .dispatch, .admit, .trace_result => unreachable,
            }
            const decoded = need_codec.readFields(s.gpa, result, spans[0..names.len], .{ .resolver = resolverOf(named.?), .function_metadata = s.function_metadata }) catch |err| return resultError(s, ref, err, "a callback result with no outcome");
            return resumeResult(s, ref, decoded);
        }
    };
}
