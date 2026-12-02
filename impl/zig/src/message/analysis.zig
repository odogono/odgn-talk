//! `analysis-v1` JSON command handlers for the Message Layer (`message.zig`).
const std = @import("std");
const model = @import("../value.zig");
const machine = @import("../machine/machine.zig");
const caps = machine.capabilities;
const shape_check = @import("../machine/shape_check.zig");
const analysis = @import("../analysis.zig");

pub fn bind(comptime message: type) type {
    return struct {
        const Allocator = std.mem.Allocator;
        const Value = model.Value;
        const Json = std.json.Value;
        const Session = message.Session;
        const GroupEntry = message.GroupEntry;
        const Out = message.Out;
        const field = message.field;
        const asText = message.asText;
        const asInt = message.asInt;
        const beginOk = message.beginOk;
        const finishOk = message.finishOk;
        const hostError = message.hostError;
        const oomReply = message.oomReply;
        const groupOf = message.groupOf;
        const textList = message.textList;
        const decodeValue = message.decodeValue;
        const decodeError = message.decodeError;

        /// Text names a frame lists, or an empty list for an absent field.
        fn textNames(a: Allocator, j: ?Json) error{ OutOfMemory, InvalidValue }![]const []const u8 {
            const v = j orelse return &.{};
            if (v != .array) return error.InvalidValue;
            const out = try a.alloc([]const u8, v.array.items.len);
            for (v.array.items, out) |x, *name| name.* = asText(x) orelse return error.InvalidValue;
            return out;
        }

        fn writeProblem(o: *Out, p: analysis.Problem) Allocator.Error!void {
            try o.raw("{\"code\":");
            try o.text(p.code);
            try o.raw(",\"line\":");
            try o.int(p.line);
            try o.raw(",\"col\":");
            try o.int(p.column);
            try o.raw(",\"endLine\":");
            try o.int(p.end_line);
            try o.raw(",\"endCol\":");
            try o.int(p.end_column);
            try o.raw(if (p.incomplete) ",\"incomplete\":true" else ",\"incomplete\":false");
            try o.raw(if (p.trailing) ",\"trailing\":true}" else ",\"trailing\":false}");
        }

        fn writeDeclarations(o: *Out, ds: []const analysis.Declared) Allocator.Error!void {
            try o.raw("[");
            for (ds, 0..) |d, i| {
                if (i > 0) try o.raw(",");
                try o.raw("{\"kind\":");
                try o.text(d.kind);
                try o.raw(",\"name\":");
                try o.text(d.name);
                if (d.word) |x| {
                    try o.raw(",\"word\":");
                    try o.text(x);
                }
                try o.raw(if (d.private) ",\"private\":true" else ",\"private\":false");
                try o.raw(",\"span\":{\"start\":");
                try o.int(d.start);
                try o.raw(",\"end\":");
                try o.int(d.end);
                try o.raw(",\"line\":");
                try o.int(d.line);
                try o.raw(",\"endLine\":");
                try o.int(d.end_line);
                try o.raw("},\"signature\":");
                try o.text(d.signature);
                try o.raw(",\"doc\":");
                try o.text(d.doc);
                if (d.arity) |x| {
                    try o.raw(",\"arity\":[");
                    try o.int(x[0]);
                    try o.raw(",");
                    try o.int(x[1]);
                    try o.raw("]");
                }
                if (d.initializer) |x| {
                    try o.raw(",\"initializer\":");
                    try o.text(x);
                }
                if (std.mem.eql(u8, d.kind, "use")) {
                    try o.raw(",\"imports\":[");
                    for (d.imports, 0..) |u, j| {
                        if (j > 0) try o.raw(",");
                        try o.raw("{\"name\":");
                        try o.text(u.name);
                        try o.raw(",\"local\":");
                        try o.text(u.local);
                        try o.raw("}");
                    }
                    try o.raw("]");
                }
                try o.raw("}");
            }
            try o.raw("]");
        }

        pub fn analyzeEntryReply(s: *Session, msg: Json, ref: i64) []u8 {
            var arena: std.heap.ArenaAllocator = .init(s.gpa);
            defer arena.deinit();
            const a = arena.allocator();
            const source = asText(field(msg, "source")) orelse return hostError(s.gpa, ref, .invalid_value);
            const handlers = textNames(a, field(msg, "handlers")) catch |e| return hostError(s.gpa, ref, if (e == error.OutOfMemory) .out_of_memory else .invalid_value);
            const bound = textNames(a, field(msg, "bound")) catch |e| return hostError(s.gpa, ref, if (e == error.OutOfMemory) .out_of_memory else .invalid_value);
            const e = analysis.entry(a, source, handlers, bound) catch return hostError(s.gpa, ref, .out_of_memory);
            var o = Out.init(s.gpa);
            defer o.deinit();
            writeEntry(&o, ref, e) catch return oomReply();
            return finishOk(s, &o, null);
        }

        fn writeEntry(o: *Out, ref: i64, e: analysis.Entry) Allocator.Error!void {
            try beginOk(o, ref);
            try o.raw("\"kind\":");
            try o.text(@tagName(e.kind));
            try o.raw(",\"doc\":");
            try o.text(@tagName(e.doc));
            if (e.problem) |p| {
                try o.raw(",\"problem\":");
                try writeProblem(o, p);
            }
            try o.raw(",\"declarations\":");
            try writeDeclarations(o, e.declarations);
            try o.raw(",\"implicit\":");
            try textList(o, e.implicit);
        }

        pub fn analyzeSourceReply(s: *Session, msg: Json, ref: i64) []u8 {
            var arena: std.heap.ArenaAllocator = .init(s.gpa);
            defer arena.deinit();
            const source = asText(field(msg, "source")) orelse return hostError(s.gpa, ref, .invalid_value);
            const r = analysis.declarations(arena.allocator(), source) catch return hostError(s.gpa, ref, .out_of_memory);
            var o = Out.init(s.gpa);
            defer o.deinit();
            beginOk(&o, ref) catch return oomReply();
            switch (r) {
                .declarations => |ds| {
                    o.raw("\"declarations\":") catch return oomReply();
                    writeDeclarations(&o, ds) catch return oomReply();
                },
                .problem => |p| {
                    o.raw("\"problem\":") catch return oomReply();
                    writeProblem(&o, p) catch return oomReply();
                },
            }
            return finishOk(s, &o, null);
        }

        pub fn analysisCatalogueReply(s: *Session, ref: i64) []u8 {
            var o = Out.init(s.gpa);
            defer o.deinit();
            writeCatalogue(&o, ref) catch return oomReply();
            return finishOk(s, &o, null);
        }

        fn writeCatalogue(o: *Out, ref: i64) Allocator.Error!void {
            try beginOk(o, ref);
            try o.raw("\"builtins\":[");
            for (analysis.builtins, 0..) |b, i| {
                if (i > 0) try o.raw(",");
                try o.raw("{\"name\":");
                try o.text(b.name);
                try o.raw(",\"call\":");
                try o.text(b.call);
                try o.raw(",\"gives\":");
                try o.text(b.gives);
                try o.raw("}");
            }
            try o.raw("],\"libraries\":[");
            for (analysis.libraries, 0..) |l, i| {
                if (i > 0) try o.raw(",");
                try o.raw("{\"name\":");
                try o.text(l.name);
                try o.raw(",\"source\":");
                try o.text(l.source);
                try o.raw("}");
            }
            try o.raw("],\"inspectReader\":");
            try o.text(analysis.inspect_reader);
        }

        pub fn messageNameReply(s: *Session, msg: Json, ref: i64) []u8 {
            const name = asText(field(msg, "name")) orelse return hostError(s.gpa, ref, .invalid_value);
            const arity = asInt(field(msg, "arity")) orelse return hostError(s.gpa, ref, .invalid_value);
            if (arity < 0) return hostError(s.gpa, ref, .invalid_value);
            var o = Out.init(s.gpa);
            defer o.deinit();
            beginOk(&o, ref) catch return oomReply();
            o.raw(if (analysis.validMessageName(name, @intCast(arity))) "\"valid\":true" else "\"valid\":false") catch return oomReply();
            return finishOk(s, &o, null);
        }

        /// The Host Shape check (ADR 0176): `value` against a Shape in the data
        /// spelling, replying with the `explain` Built-in's report. Pure and
        /// uncharged; an optional `group` resolves Host Objects and Function Values.
        pub fn explainReply(s: *Session, msg: Json, ref: i64) []u8 {
            const gpa = s.gpa;
            const entry: ?*GroupEntry = if (field(msg, "group") != null) groupOf(s, msg) orelse return hostError(gpa, ref, .invalid_value) else null;
            const vj = field(msg, "value") orelse return hostError(gpa, ref, .invalid_value);
            const sj = field(msg, "shape") orelse return hostError(gpa, ref, .invalid_value);
            const v = decodeValue(gpa, vj, entry) catch |e| return hostError(gpa, ref, decodeError(e));
            defer v.release();
            const shape = caps.Shape.fromJson(gpa, sj) catch |e| return hostError(gpa, ref, if (e == error.OutOfMemory) .out_of_memory else .invalid_value);
            defer shape.release();
            var arena: std.heap.ArenaAllocator = .init(gpa);
            defer arena.deinit();
            const outcome = shape_check.check(arena.allocator(), gpa, v, shape, false) catch return hostError(gpa, ref, .out_of_memory);
            defer outcome.release();
            var records: std.ArrayList(*Value) = .empty;
            defer {
                for (records.items) |r| r.release();
                records.deinit(gpa);
            }
            for (outcome.diagnostics) |d| {
                const r = shape_check.record(gpa, d) catch return hostError(gpa, ref, .out_of_memory);
                records.append(gpa, r) catch {
                    r.release();
                    return hostError(gpa, ref, .out_of_memory);
                };
            }
            const report = model.list(gpa, records.items) catch return hostError(gpa, ref, .out_of_memory);
            defer report.release();
            var o = Out.init(gpa);
            defer o.deinit();
            beginOk(&o, ref) catch return oomReply();
            o.raw("\"value\":") catch return oomReply();
            o.value(report) catch return oomReply();
            return finishOk(s, &o, null);
        }
    };
}
