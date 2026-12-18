//! WASI reactor exports (`talk_buffer`, `talk_send`, `talk_send_chunk`,
//! `talk_reply_next`, `_initialize`) and the optional framed WASI stdio
//! inline transport for `message.zig`.
const std = @import("std");
const builtin = @import("builtin");
const message = @import("../message.zig");

const Session = message.Session;
const max_frame = message.max_frame;
const max_message = message.max_message;
const more_chunks = message.more_chunks;
const transport = message.transport;
const protocolError = message.protocolError;

const export_allocator = @import("../process_allocator.zig").allocator;
var instance: ?*Session = null;
var in_buffer: []u8 = &.{};
var reply_buffer: message.Reply = .{};

fn session() ?*Session {
    if (instance == null) instance = Session.init(export_allocator);
    return instance;
}

fn bufferExport(n: usize) callconv(.c) usize {
    if (n == 0 or n > max_frame) return 0;
    if (instance) |s| s.takeInput(&in_buffer);
    if (in_buffer.len < n) {
        const grown = export_allocator.alloc(u8, n) catch return 0;
        export_allocator.free(in_buffer);
        in_buffer = grown;
    }
    return @intFromPtr(in_buffer.ptr);
}

fn sendExport(n: usize) callconv(.c) u64 {
    const s = session() orelse return 0;
    if (chunk_input.items.len != 0 or reply_at < reply_buffer.bytes.len) @trap();
    s.inline_io = wasiInline;
    const reply: message.Reply = if (n == 0 or n > in_buffer.len)
        .{ .bytes = protocolError(s.gpa, 0, "no frame of that length") }
    else
        transport(s, in_buffer[0..n]);
    // The Session allocates with export_allocator, so its reply is kept
    // as is until the next export, not copied.
    reply_buffer.release(export_allocator);
    reply_buffer = reply;
    reply_at = reply_buffer.bytes.len;
    return (@as(u64, @intCast(@intFromPtr(reply_buffer.bytes.ptr))) << 32) | @as(u64, @intCast(reply_buffer.bytes.len));
}

// Only negotiated WASI callers use these exports. Intermediate input chunks
// never reach the dispatcher. The reply retains its existing ownership until
// the following request starts; readers advance through bounded windows.
var chunk_input: std.ArrayList(u8) = .empty;
var reply_at: usize = 0;

fn nextReplyChunk() u64 {
    if (reply_at >= reply_buffer.bytes.len) return 0;
    const n = @min(max_frame, reply_buffer.bytes.len - reply_at);
    const ptr = @intFromPtr(reply_buffer.bytes.ptr + reply_at);
    reply_at += n;
    const count = n | (if (reply_at < reply_buffer.bytes.len) more_chunks else @as(usize, 0));
    return (@as(u64, @intCast(ptr)) << 32) | @as(u64, @intCast(count));
}

fn chunkExport(tagged: usize) callconv(.c) u64 {
    const s = session() orelse return 0;
    if (!s.chunked_wasi or reply_at < reply_buffer.bytes.len) @trap();
    const n = tagged & ~more_chunks;
    if (n == 0 or n > max_frame or n > in_buffer.len or chunk_input.items.len > max_message - n) @trap();
    const more = tagged & more_chunks != 0;
    if (chunk_input.items.len == 0) {
        reply_buffer.release(export_allocator);
        reply_buffer = .{};
        reply_at = 0;
    }
    // The common single-chunk path needs no extra input copy.
    if (more or chunk_input.items.len != 0) {
        chunk_input.appendSlice(export_allocator, in_buffer[0..n]) catch @trap();
        if (more) return 0;
    }
    s.inline_io = wasiInline;
    const input = if (chunk_input.items.len != 0) chunk_input.items else in_buffer[0..n];
    reply_buffer = transport(s, input);
    if (reply_buffer.bytes.len > max_message) @trap();
    chunk_input.deinit(export_allocator);
    chunk_input = .empty;
    reply_at = 0;
    return nextReplyChunk();
}

fn nextReplyExport() callconv(.c) u64 {
    const s = session() orelse return 0;
    if (!s.chunked_wasi) return 0;
    return nextReplyChunk();
}

fn initializeExport() callconv(.c) void {
    _ = session();
}

comptime {
    if (builtin.target.os.tag == .wasi) {
        @export(&bufferExport, .{ .name = "talk_buffer" });
        @export(&sendExport, .{ .name = "talk_send" });
        @export(&chunkExport, .{ .name = "talk_send_chunk" });
        @export(&nextReplyExport, .{ .name = "talk_reply_next" });
        @export(&initializeExport, .{ .name = "_initialize" });
    }
}

// The reactor's optional inline transport uses framed WASI stdio. Hosts which
// do not negotiate it never read or write stdio from talk_send.
var inline_buffer: std.ArrayList(u8) = .empty;
fn wasiInline(event: []const u8) ?[]const u8 {
    if (builtin.target.os.tag != .wasi) return null;
    const wasi = std.os.wasi;
    // Each WASI call crosses into the Host, so the header and event go in
    // one gathered write, and the reply usually arrives in one read.
    const chunked = session().?.chunked_wasi;
    if (event.len > (if (chunked) max_message else max_frame)) @trap();
    var at: usize = 0;
    while (at < event.len) {
        const n = @min(max_frame, event.len - at);
        var header: [4]u8 = undefined;
        const count = n | (if (at + n < event.len) more_chunks else @as(usize, 0));
        std.mem.writeInt(u32, &header, @intCast(count), .big);
        var parts = [_]wasi.ciovec_t{ .{ .base = &header, .len = header.len }, .{ .base = event.ptr + at, .len = n } };
        var first: usize = 0;
        var skipped: usize = 0;
        while (first < parts.len) {
            var written: usize = 0;
            if (wasi.fd_write(1, parts[first..].ptr, parts.len - first, &written) != .SUCCESS or written == 0) @trap();
            skipped += written;
            while (first < parts.len and skipped >= parts[first].len) {
                skipped -= parts[first].len;
                first += 1;
            }
            if (first < parts.len) {
                parts[first].base += skipped;
                parts[first].len -= skipped;
                skipped = 0;
            }
        }
        at += n;
    }
    if (inline_buffer.capacity > max_frame) {
        inline_buffer.deinit(export_allocator);
        inline_buffer = .empty;
    } else inline_buffer.clearRetainingCapacity();
    var input: WasiInlineInput = .{};
    while (true) {
        var header: [4]u8 = undefined;
        if (!input.read(&header)) @trap();
        const count = std.mem.readInt(u32, &header, .big);
        const more = chunked and count & more_chunks != 0;
        const size = if (chunked) count & ~more_chunks else count;
        if (size == 0 or size > max_frame or inline_buffer.items.len > max_message - size) @trap();
        const start = inline_buffer.items.len;
        inline_buffer.resize(export_allocator, start + size) catch @trap();
        if (!input.read(inline_buffer.items[start..])) @trap();
        if (!more) {
            if (input.start != input.end) @trap();
            return inline_buffer.items;
        }
    }
}

// Read small acknowledgements with their header in one WASI call, as before
// chunking. Keep prefetched bytes when a short chunk ends inside that read.
const WasiInlineInput = struct {
    buffer: [256]u8 = undefined,
    start: usize = 0,
    end: usize = 0,

    fn read(r: *WasiInlineInput, bytes: []u8) bool {
        var rest = bytes;
        while (rest.len > 0) {
            if (r.start < r.end) {
                const n = @min(rest.len, r.end - r.start);
                @memcpy(rest[0..n], r.buffer[r.start..][0..n]);
                r.start += n;
                rest = rest[n..];
            } else if (rest.len > r.buffer.len) {
                return wasiRead(rest);
            } else {
                const vec = [_]std.os.wasi.iovec_t{.{ .base = &r.buffer, .len = r.buffer.len }};
                var n: usize = 0;
                if (std.os.wasi.fd_read(0, &vec, 1, &n) != .SUCCESS or n == 0) return false;
                r.start = 0;
                r.end = n;
            }
        }
        return true;
    }
};

fn wasiRead(bytes: []u8) bool {
    if (builtin.target.os.tag != .wasi) return false;
    var at: usize = 0;
    while (at < bytes.len) {
        const vec = [_]std.os.wasi.iovec_t{.{ .base = bytes[at..].ptr, .len = bytes.len - at }};
        var n: usize = 0;
        if (std.os.wasi.fd_read(0, &vec, 1, &n) != .SUCCESS or n == 0) return false;
        at += n;
    }
    return true;
}
