//! Chapter 11's one-line display form. The reader returns the consumed length
//! as well as a value, so Trace keys can follow a filled value on the same line.
const std = @import("std");
const model = @import("value.zig");
const utf8 = @import("unicode/utf8.zig");
const Value = model.Value;
/// Every refusal the writer can report, including the writer's own failure.
pub const Error = model.Error || error{WriteFailed};
fn hidden(cp: u21) bool {
    return cp < 32 or (cp >= 127 and cp <= 159) or cp == 0x61c or cp == 0x200e or cp == 0x200f or (cp >= 0x2028 and cp <= 0x202e) or (cp >= 0x2066 and cp <= 0x2069) or cp == 0xfeff;
}
fn word(s: []const u8) bool {
    if (s.len == 0 or !(std.ascii.isAlphabetic(s[0]) or s[0] == '_')) return false;
    for (s) |c| if (!(std.ascii.isAlphanumeric(c) or c == '_')) return false;
    return true;
}
fn text(w: *std.Io.Writer, s: []const u8) !void {
    var pos: usize = 0;
    var first = true;
    while (pos < s.len) {
        if (!first) try w.writeAll(" & ");
        first = false;
        const cp = utf8.decode(s, pos);
        if (cp == '"' or hidden(cp)) {
            switch (cp) {
                '"' => try w.writeAll("quote"),
                '\n' => try w.writeAll("newline"),
                '\t' => try w.writeAll("tab"),
                else => try w.print("fromCodePoint({d})", .{cp}),
            }
            pos += utf8.sequenceLength(s[pos]);
        } else {
            const start = pos;
            while (pos < s.len) {
                const c = utf8.decode(s, pos);
                if (c == '"' or hidden(c)) break;
                pos += utf8.sequenceLength(s[pos]);
            }
            try w.writeByte('"');
            try w.writeAll(s[start..pos]);
            try w.writeByte('"');
        }
    }
    if (first) try w.writeAll("\"\"");
}
fn key(w: *std.Io.Writer, s: []const u8) !void {
    if (word(s)) return w.writeAll(s);
    if (s.len > 0 and (s[0] == '"' or hidden(utf8.decode(s, 0)))) try w.writeAll("\"\" & ");
    try text(w, s);
}
/// Whether `s` is a Word, Reserved Words included: a Path key written bare.
pub fn pathWord(s: []const u8) bool {
    if (s.len == 0 or !(std.ascii.isAlphabetic(s[0]) or s[0] == '_')) return false;
    for (s) |c| if (!(std.ascii.isAlphanumeric(c) or c == '_')) return false;
    return true;
}
/// Writes a Path's text form (chapter 3, Paths): `/` before each segment,
/// a Word key bare, a position as its digits, another key quoted, or as a
/// hole holding its display form when quoted text can't show it.
pub fn writePath(w: *std.Io.Writer, segments: []const *Value) Error!void {
    if (segments.len == 0) return w.writeByte('/');
    for (segments) |seg| {
        try w.writeByte('/');
        switch (seg.data) {
            .number => |n| {
                const s = try n.string(seg.allocator);
                defer seg.allocator.free(s);
                try w.writeAll(s);
            },
            .text => |t| {
                if (pathWord(t)) {
                    try w.writeAll(t);
                    continue;
                }
                var plain = true;
                var it = utf8.Iterator{ .bytes = t };
                while (it.next()) |cp| if (cp == '"' or hidden(cp)) {
                    plain = false;
                    break;
                };
                if (plain) {
                    try w.writeByte('"');
                    try w.writeAll(t);
                    try w.writeByte('"');
                } else {
                    try w.writeAll("${");
                    try text(w, t);
                    try w.writeByte('}');
                }
            },
            else => unreachable,
        }
    }
}
/// Writes source text as display-form text, its scalars exactly as given,
/// as a Trace's `source` field does.
pub fn writeSource(w: *std.Io.Writer, s: []const u8) Error!void {
    return text(w, s);
}

/// Reads a Trace's `source` field: display-form text whose scalars are kept
/// exactly as written, without NFC.
pub fn readSource(a: std.mem.Allocator, input: []const u8) model.Error![]u8 {
    if (!utf8.validate(input)) return error.InvalidValue;
    var r: Reader = .{ .allocator = a, .input = input };
    const source = try r.sourceText();
    errdefer a.free(source);
    if (r.pos != input.len) return error.InvalidValue;
    return source;
}

/// Writes `v`'s one-line display form. A Function writes its stored source.
pub fn write(w: *std.Io.Writer, v: *const Value) Error!void {
    return writeWith(w, v, false);
}

/// Writes `v` as a Trace writes it: a Core-raised error map without its
/// `message`, wherever the map appears.
pub fn writeTrace(w: *std.Io.Writer, v: *const Value) Error!void {
    return writeWith(w, v, true);
}

/// One step of writing a value: a value, literal punctuation, or a map
/// key with its `: `. Containers push their parts, so nesting deepens a
/// heap work list rather than the native stack.
const Step = union(enum) { value: *const Value, punctuation: []const u8, key: []const u8 };

fn writeWith(w: *std.Io.Writer, root: *const Value, trace: bool) Error!void {
    const gpa = root.allocator;
    var steps: std.ArrayList(Step) = .empty;
    defer steps.deinit(gpa);
    try steps.append(gpa, .{ .value = root });
    while (steps.pop()) |step| switch (step) {
        .punctuation => |s| try w.writeAll(s),
        .key => |k| {
            try key(w, k);
            try w.writeAll(": ");
        },
        .value => |v| try writeOne(w, v, trace, gpa, &steps),
    };
}

/// Writes a scalar, or opens a container and pushes its parts last first.
fn writeOne(w: *std.Io.Writer, v: *const Value, trace: bool, gpa: std.mem.Allocator, steps: *std.ArrayList(Step)) Error!void {
    const a = v.allocator;
    switch (v.data) {
        .nothing => try w.writeAll("nothing"),
        .bool => |b| try w.writeAll(if (b) "true" else "false"),
        .number => |n| {
            const s = try n.string(a);
            defer a.free(s);
            try w.writeAll(s);
        },
        .quantity => |q| {
            const s = try q.number.string(a);
            defer a.free(s);
            try w.writeAll(s);
            try w.writeByte(' ');
            const u = try q.unit.string(a, model.Decimal.order(q.number, model.Decimal.fromInt(@as(i32, 1))) != .eq and model.Decimal.order(q.number, model.Decimal.fromInt(@as(i32, -1))) != .eq);
            defer a.free(u);
            try w.writeAll(u);
        },
        .text => |s| try text(w, s),
        .bytes => |s| {
            try w.writeAll("<<");
            for (s, 0..) |b, i| {
                if (i > 0) try w.writeAll(", ");
                try w.print("0x{X:0>2}", .{b});
            }
            try w.writeAll(">>");
        },
        .list => |xs| {
            try w.writeByte('[');
            try steps.ensureUnusedCapacity(gpa, 2 * xs.len + 1);
            steps.appendAssumeCapacity(.{ .punctuation = "]" });
            var i = xs.len;
            while (i > 0) {
                i -= 1;
                steps.appendAssumeCapacity(.{ .value = xs[i] });
                if (i > 0) steps.appendAssumeCapacity(.{ .punctuation = ", " });
            }
        },
        .map => |xs| {
            try w.writeByte('{');
            try steps.ensureUnusedCapacity(gpa, 3 * xs.len + 1);
            steps.appendAssumeCapacity(.{ .punctuation = "}" });
            var first: ?usize = null;
            for (0..xs.len) |i| {
                const x = xs.at(i);
                if (trace and v.core_message and std.mem.eql(u8, x.key, "message")) continue;
                first = i;
                break;
            }
            var i = xs.len;
            while (i > 0) {
                i -= 1;
                const x = xs.at(i);
                if (trace and v.core_message and std.mem.eql(u8, x.key, "message")) continue;
                steps.appendAssumeCapacity(.{ .value = x.value });
                steps.appendAssumeCapacity(.{ .key = x.key });
                if (i != first.?) steps.appendAssumeCapacity(.{ .punctuation = ", " });
            }
        },
        .range => |r| {
            try steps.ensureUnusedCapacity(gpa, 3);
            steps.appendAssumeCapacity(.{ .value = r.to });
            steps.appendAssumeCapacity(.{ .punctuation = ".." });
            steps.appendAssumeCapacity(.{ .value = r.from });
        },
        .civil_date => |f| {
            const s = try model.dates.string(a, f, false);
            defer a.free(s);
            try w.writeAll(s);
        },
        .instant => |t| {
            const s = try model.dates.string(a, model.dates.fields(t), true);
            defer a.free(s);
            try w.writeAll(s);
        },
        .pattern => |s| try w.writeAll(s),
        .function => |f| try w.writeAll(f.display),
        .path => |segs| try writePath(w, segs),
        .object => |o| {
            try w.writeAll("<object ");
            try w.writeAll(o.kind);
            try w.writeByte(' ');
            try text(w, o.id);
            try w.writeByte('>');
        },
    }
}
/// `v`'s display form, owned by the caller.
pub fn string(a: std.mem.Allocator, v: *const Value) Error![]u8 {
    var out: std.Io.Writer.Allocating = .init(a);
    defer out.deinit();
    write(&out.writer, v) catch |err| return if (err == error.WriteFailed) error.OutOfMemory else err;
    return out.toOwnedSlice();
}
/// A Function token can be valid but belong to another Group.
pub const ResolveError = model.Error || error{WrongGroup};

/// A Group's lookups for the values a reader cannot build alone. `object`
/// finds an existing Host Object by kind and id; `function` finds a Function
/// Value by its display source. Each returns an owned reference; without
/// one, that kind is refused.
pub const Resolver = struct {
    context: ?*anyopaque = null,
    object: ?*const fn (?*anyopaque, []const u8, []const u8) model.Error!*Value = null,
    function: ?*const fn (?*anyopaque, []const u8) model.Error!*Value = null,
    /// The message layer's `{"$function": [home, display, token]}`; the
    /// tag is refused without it.
    function_token: ?*const fn (?*anyopaque, []const u8, []const u8, []const u8) ResolveError!*Value = null,
    /// The Transcript-only `{"$sessionFunction": handle}` reference;
    /// refused outside Session replay. Returns an owned Function reference.
    session_function: ?*const fn (?*anyopaque, []const u8) model.Error!*Value = null,
    /// The message layer's `{"$coreError": [[key, value], …]}` under
    /// `core-message-v1`; the tag is refused without it.
    core_error: bool = false,
};
/// Reads one display-form value from `input` at `pos`, leaving `pos` after it.
pub const Reader = struct {
    allocator: std.mem.Allocator,
    input: []const u8,
    pos: usize = 0,
    resolver: Resolver = .{},
    /// Consumes `s` if the input continues with it.
    pub fn take(self: *Reader, s: []const u8) bool {
        if (std.mem.startsWith(u8, self.input[self.pos..], s)) {
            self.pos += s.len;
            return true;
        }
        return false;
    }
    fn expect(self: *Reader, s: []const u8) model.Error!void {
        if (!self.take(s)) return error.InvalidValue;
    }
    fn textPiece(self: *Reader, out: *std.ArrayList(u8)) model.Error!void {
        const a = self.allocator;
        if (self.take("\"")) {
            const start = self.pos;
            while (self.pos < self.input.len and self.input[self.pos] != '"') : (self.pos += 1) {
                if (self.input[self.pos] < 32) return error.InvalidValue;
            }
            const s = self.input[start..self.pos];
            if (!utf8.validate(s)) return error.InvalidValue;
            var it = utf8.Iterator{ .bytes = s };
            while (it.next()) |cp| if (hidden(cp)) return error.InvalidValue;
            try out.appendSlice(a, s);
            try self.expect("\"");
        } else if (self.take("quote")) try out.append(a, '"') else if (self.take("newline")) try out.append(a, '\n') else if (self.take("tab")) try out.append(a, '\t') else if (self.take("fromCodePoint(")) {
            const start = self.pos;
            while (self.pos < self.input.len and std.ascii.isDigit(self.input[self.pos])) : (self.pos += 1) {}
            const cp = std.fmt.parseInt(u21, self.input[start..self.pos], 10) catch return error.InvalidValue;
            if (cp > 0x10ffff or (cp >= 0xd800 and cp <= 0xdfff)) return error.InvalidValue;
            try self.expect(")");
            var buf: [4]u8 = undefined;
            const len = utf8.encode(cp, &buf);
            try out.appendSlice(a, buf[0..len]);
        } else return error.InvalidValue;
    }
    /// Consume a display-form source inside a larger record, without NFC.
    pub fn sourceText(self: *Reader) model.Error![]u8 {
        var out: std.ArrayList(u8) = .empty;
        errdefer out.deinit(self.allocator);
        try self.textPiece(&out);
        while (self.take(" & ")) try self.textPiece(&out);
        return out.toOwnedSlice(self.allocator);
    }
    fn readText(self: *Reader) model.Error!*Value {
        var out: std.ArrayList(u8) = .empty;
        defer out.deinit(self.allocator);
        try self.textPiece(&out);
        while (self.take(" & ")) try self.textPiece(&out);
        return model.text(self.allocator, out.items);
    }
    /// A list or map whose items are still being read.
    const Open = union(enum) {
        list: std.ArrayList(*Value),
        map: struct { pairs: std.ArrayList(model.Pair) = .empty, key: ?[]u8 = null },

        fn deinit(o: *Open, a: std.mem.Allocator) void {
            switch (o.*) {
                .list => |*items| {
                    for (items.items) |v| v.release();
                    items.deinit(a);
                },
                .map => |*m| {
                    for (m.pairs.items) |p| {
                        a.free(p.key);
                        p.value.release();
                    }
                    m.pairs.deinit(a);
                    if (m.key) |k| a.free(k);
                },
            }
        }
    };
    /// Reads the value at `pos`. Open lists and maps wait on a heap stack,
    /// so a deeply nested value never deepens the native stack.
    pub fn read(self: *Reader) model.Error!*Value {
        const a = self.allocator;
        var open: std.ArrayList(Open) = .empty;
        defer {
            for (open.items) |*o| o.deinit(a);
            open.deinit(a);
        }
        while (true) {
            var v: *Value = undefined;
            if (self.take("[")) {
                if (!self.take("]")) {
                    try open.append(a, .{ .list = .empty });
                    continue;
                }
                v = try model.list(a, &.{});
            } else if (self.take("{")) {
                if (!self.take("}")) {
                    try open.append(a, .{ .map = .{} });
                    open.items[open.items.len - 1].map.key = try self.mapKey();
                    continue;
                }
                v = try model.map(a, &.{});
            } else v = try self.leaf();
            // Hand the finished value to the container it completes, closing
            // each container it finishes in turn.
            while (true) {
                if (open.items.len == 0) return v;
                const top = &open.items[open.items.len - 1];
                switch (top.*) {
                    .list => |*items| {
                        items.append(a, v) catch {
                            v.release();
                            return error.OutOfMemory;
                        };
                        if (!self.take("]")) {
                            try self.expect(", ");
                            break;
                        }
                        v = try model.list(a, items.items);
                    },
                    .map => |*m| {
                        m.pairs.append(a, .{ .key = m.key.?, .value = v }) catch {
                            v.release();
                            return error.OutOfMemory;
                        };
                        m.key = null;
                        if (!self.take("}")) {
                            try self.expect(", ");
                            m.key = try self.mapKey();
                            break;
                        }
                        v = try model.map(a, m.pairs.items);
                    },
                }
                var done = open.pop().?;
                done.deinit(a);
            }
        }
    }
    /// A map key and its `: `, owned by the caller.
    fn mapKey(self: *Reader) model.Error![]u8 {
        const a = self.allocator;
        var k: []u8 = undefined;
        if (self.pos < self.input.len and self.input[self.pos] == '"') {
            const v = try self.readText();
            defer v.release();
            k = try a.dupe(u8, v.data.text);
        } else {
            const begin = self.pos;
            while (self.pos < self.input.len and (std.ascii.isAlphanumeric(self.input[self.pos]) or self.input[self.pos] == '_')) : (self.pos += 1) {}
            if (!word(self.input[begin..self.pos])) return error.InvalidValue;
            k = try a.dupe(u8, self.input[begin..self.pos]);
        }
        errdefer a.free(k);
        try self.expect(": ");
        return k;
    }
    /// Reads a value that is not a list or map.
    fn leaf(self: *Reader) model.Error!*Value {
        const a = self.allocator;
        const start = self.pos;
        if (self.pos >= self.input.len) return error.InvalidValue;
        if (self.input[self.pos] == '"' or std.mem.startsWith(u8, self.input[self.pos..], "quote") or std.mem.startsWith(u8, self.input[self.pos..], "newline") or std.mem.startsWith(u8, self.input[self.pos..], "tab") or std.mem.startsWith(u8, self.input[self.pos..], "fromCodePoint(")) return self.readText();
        if (self.input[self.pos] == '/') return self.readPath();
        if (self.take("nothing")) return model.scalar(a, .nothing);
        if (self.take("true")) return model.scalar(a, .{ .bool = true });
        if (self.take("false")) return model.scalar(a, .{ .bool = false });
        if (self.take("<<")) {
            var out: std.ArrayList(u8) = .empty;
            defer out.deinit(a);
            if (!self.take(">>")) while (true) {
                try self.expect("0x");
                if (self.input.len - self.pos < 2) return error.InvalidValue;
                const b = std.fmt.parseInt(u8, self.input[self.pos .. self.pos + 2], 16) catch return error.InvalidValue;
                self.pos += 2;
                try out.append(a, b);
                if (self.take(">>")) break;
                try self.expect(", ");
            };
            return model.bytes(a, out.items);
        }
        if (self.take("<object ")) {
            const begin = self.pos;
            while (self.pos < self.input.len and self.input[self.pos] != ' ') : (self.pos += 1) {}
            const kind = self.input[begin..self.pos];
            try self.expect(" ");
            const id = try self.readText();
            defer id.release();
            try self.expect(">");
            const resolve = self.resolver.object orelse return error.InvalidValue;
            return resolve(self.resolver.context, kind, id.data.text);
        }
        if (self.take("<")) {
            var nesting: usize = 1;
            var quoted = false;
            while (self.pos < self.input.len and nesting > 0) : (self.pos += 1) {
                const c = self.input[self.pos];
                if (c == '"') quoted = !quoted;
                if (!quoted) {
                    if (c == '<') nesting += 1;
                    if (c == '>') nesting -= 1;
                }
            }
            if (nesting != 0) return error.InvalidValue;
            const source = self.input[start..self.pos];
            if (!std.mem.startsWith(u8, source, "<function ")) return @import("pattern.zig").parse(a, source);
            const resolve = self.resolver.function orelse return error.InvalidValue;
            return resolve(self.resolver.context, source);
        }
        // ISO dates are distinguishable from a number by the first hyphen.
        if (self.input.len - self.pos >= 10 and self.input[self.pos + 4] == '-' and self.input[self.pos + 7] == '-') {
            while (self.pos < self.input.len and std.mem.indexOfScalar(u8, "0123456789-T:.Z", self.input[self.pos]) != null) : (self.pos += 1) {}
            const s = self.input[start..self.pos];
            if (s[s.len - 1] == 'Z') return model.scalar(a, .{ .instant = try model.dates.parseInstant(s) });
            return model.scalar(a, .{ .civil_date = try model.dates.parseCivil(s) });
        }
        const v = try self.number();
        errdefer v.release();
        if (self.take("..")) {
            // A range's ends are numbers or Quantities.
            if (self.pos >= self.input.len) return error.InvalidValue;
            const to = try self.number();
            defer to.release();
            const r = try model.range(a, v, to);
            v.release();
            return r;
        }
        return v;
    }
    /// Reads a Path's display form, holes holding display-form text.
    fn readPath(self: *Reader) model.Error!*Value {
        const a = self.allocator;
        var segs: std.ArrayList(*Value) = .empty;
        defer {
            for (segs.items) |v| v.release();
            segs.deinit(a);
        }
        try self.expect("/");
        if (self.pos >= self.input.len or !pathSegmentStart(self.input[self.pos])) return model.path(a, &.{});
        while (true) {
            const c = self.input[self.pos];
            if (c == '"') {
                const v = try self.readQuotedKey();
                segs.append(a, v) catch |e| {
                    v.release();
                    return e;
                };
            } else if (self.take("${")) {
                const v = try self.readText();
                errdefer v.release();
                try self.expect("}");
                try segs.append(a, v);
            } else if (c == '-' or std.ascii.isDigit(c)) {
                const start = self.pos;
                if (c == '-') self.pos += 1;
                while (self.pos < self.input.len and std.ascii.isDigit(self.input[self.pos])) : (self.pos += 1) {}
                if (model.badPosition(self.input[start..self.pos])) return error.InvalidValue;
                const v = try model.scalar(a, .{ .number = try model.Decimal.parse(self.input[start..self.pos]) });
                segs.append(a, v) catch |e| {
                    v.release();
                    return e;
                };
            } else {
                const start = self.pos;
                while (self.pos < self.input.len and (std.ascii.isAlphanumeric(self.input[self.pos]) or self.input[self.pos] == '_')) : (self.pos += 1) {}
                if (!pathWord(self.input[start..self.pos])) return error.InvalidValue;
                const v = try model.text(a, self.input[start..self.pos]);
                segs.append(a, v) catch |e| {
                    v.release();
                    return e;
                };
            }
            if (!(self.pos + 1 < self.input.len and self.input[self.pos] == '/' and pathSegmentStart(self.input[self.pos + 1]))) break;
            self.pos += 1;
        }
        return model.path(a, segs.items);
    }
    fn readQuotedKey(self: *Reader) model.Error!*Value {
        try self.expect("\"");
        const start = self.pos;
        while (self.pos < self.input.len and self.input[self.pos] != '"') : (self.pos += 1) {}
        const s = self.input[start..self.pos];
        try self.expect("\"");
        return model.text(self.allocator, s);
    }
    /// Reads a number, or a Quantity with its Unit.
    fn number(self: *Reader) model.Error!*Value {
        const a = self.allocator;
        const start = self.pos;
        if (self.input[self.pos] == '-') self.pos += 1;
        while (self.pos < self.input.len and std.ascii.isDigit(self.input[self.pos])) : (self.pos += 1) {}
        if (self.pos < self.input.len and self.input[self.pos] == '.' and !std.mem.startsWith(u8, self.input[self.pos..], "..")) {
            self.pos += 1;
            while (self.pos < self.input.len and std.ascii.isDigit(self.input[self.pos])) : (self.pos += 1) {}
        }
        const n = try model.Decimal.parse(self.input[start..self.pos]);
        // Never consume the next Trace key as a Unit (chapter 11).
        if (self.pos < self.input.len and self.input[self.pos] == ' ') {
            const unit_start = self.pos + 1;
            var end = unit_start;
            while (end < self.input.len and (std.ascii.isAlphanumeric(self.input[end]) or std.mem.indexOfScalar(u8, "*/^", self.input[end]) != null)) : (end += 1) {}
            if (end > unit_start and !(end < self.input.len and self.input[end] == '=')) {
                const v = try model.quantity(a, n, self.input[unit_start..end]);
                self.pos = end;
                return v;
            }
        }
        return model.scalar(a, .{ .number = n });
    }
};
fn pathSegmentStart(c: u8) bool {
    return c == '"' or c == '$' or c == '-' or c == '_' or std.ascii.isAlphanumeric(c);
}
/// Reads `input` as exactly one display-form value.
pub fn parse(a: std.mem.Allocator, input: []const u8, resolver: Resolver) model.Error!*Value {
    if (!utf8.validate(input)) return error.InvalidValue;
    var r: Reader = .{ .allocator = a, .input = input, .resolver = resolver };
    const v = try r.read();
    errdefer v.release();
    if (r.pos != input.len) return error.InvalidValue;
    return v;
}
test "every data kind display round trips, hidden scalars and quoted keys" {
    const a = std.testing.allocator;
    for ([_][]const u8{ "nothing", "true", "false", "7.50", "2.50 GBP", "3 days", "<<0x0D, 0x0A>>", "[nothing, {a: 1, offer: 2}]", "3 m..7 cm", "/", "/a/-1/\"first name\"/${\"x\" & tab}/to", "2026-09-27T14:30:00.5", "1969-12-31T23:59:59.999999Z", "\"say \" & quote & \"hi\" & quote", "{\"\" & quote: newline & tab & fromCodePoint(13)}" }) |s| {
        const v = try parse(a, s, .{});
        defer v.release();
        const rendered = try string(a, v);
        defer a.free(rendered);
        try std.testing.expectEqualStrings(s, rendered);
        const copy = try parse(a, rendered, .{});
        defer copy.release();
        try std.testing.expect(try v.equal(copy));
    }
}

test "display reading refuses positions a Path can't hold" {
    const gpa = std.testing.allocator;
    for ([_][]const u8{ "/0", "/-0", "/01", "/a/2147483648", "/-99999999999" }) |s| {
        try std.testing.expectError(error.InvalidValue, parse(gpa, s, .{}));
    }
    const v = try parse(gpa, "/a/-2147483647", .{});
    defer v.release();
    try std.testing.expectEqual(@as(usize, 2), v.data.path.len);
}
