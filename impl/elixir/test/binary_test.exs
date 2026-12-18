defmodule NorthTalk.BinaryTest do
  use ExUnit.Case, async: true
  alias NorthTalk.{Binary, HostError}

  @vectors "../testdata/envelope-frames.json"
           |> File.read!()
           |> Jason.decode!()
           # JSON-only vectors have no frame; envelope:check owns them.
           |> Enum.filter(&Map.has_key?(&1, "hex"))
           |> Enum.map(&[&1["name"], &1["tree"], &1["hex"]])

  defp json(text), do: Jason.decode!(text, objects: :ordered_objects, floats: :decimals)
  defp plain(%Jason.OrderedObject{values: values}), do: Map.new(values, fn {k, v} -> {k, plain(v)} end)
  defp plain(map) when is_map(map) and not is_struct(map), do: Map.new(map, fn {k, v} -> {k, plain(v)} end)
  defp plain(list) when is_list(list), do: Enum.map(list, &plain/1)
  defp plain(other), do: other

  for [name, text, hex] <- @vectors do
    test "shared fields envelope: #{name}" do
      text = unquote(text)
      bytes = Base.decode16!(unquote(hex), case: :lower)
      assert Binary.encode(json(text)) == bytes
      decoded = Binary.decode(bytes)
      assert Binary.encode(decoded) == bytes
      assert plain(decoded) == plain(json(text))
    end
  end

  test "a cancellation also requires its Broadcast id" do
    assert_raise HostError, fn ->
      Binary.encode(%{
        "ref" => 1,
        "ok" => %{"state" => "idle", "fuelUsed" => 0, "reports" => [%{"kind" => "broadcast cancelled"}]}
      })
    end

    [_, _, hex] = Enum.find(@vectors, &(hd(&1) == "codec-broadcast-cancelled"))
    bytes = Base.decode16!(String.replace(hex, "0d060112026231", "0d060100"), case: :lower)
    assert_raise HostError, fn -> Binary.decode(bytes) end
  end

  test "a drain requires protocol text and an explicit list of protocol texts" do
    [_, _, hex] = Enum.find(@vectors, &(hd(&1) == "codec-broadcast-drained-multiple"))
    fields = "1202623106021202643312026434"
    assert String.contains?(hex, fields)

    for invalid <- ["0006021202643312026434", "1202623100", "12026231060105026433"] do
      bytes = Base.decode16!(String.replace(hex, fields, invalid), case: :lower)
      assert_raise HostError, fn -> Binary.decode(bytes) end
    end
  end

  test "settlement records refuse malformed widths, kinds and outcomes" do
    prefix = "4e544201010a060603011201670000000601"

    for record <- [
          "06051201631206616e73776572000000",
          "0700",
          "0606001206616e7377657200000000",
          "0606120163120362616400000000",
          "0606120163030100000000",
          "06061201631206616e73776572001201660000"
        ] do
      bytes = Base.decode16!(prefix <> record, case: :lower)
      assert_raise HostError, fn -> Binary.decode(bytes) end
    end
  end

  test "a two-field host error from a reactor before Target Retirement reads" do
    [_, text, hex] = Enum.find(@vectors, &(hd(&1) == "legacy-completion-all-reports"))
    # The current `host error` has code, detail and delivery; the older
    # reactor wrote only code and detail.
    current = "0b0603120163" <> "00" <> "00"
    assert String.contains?(hex, current)
    legacy = String.replace(hex, current, "0b0602120163" <> "00")
    assert plain(Binary.decode(Base.decode16!(legacy, case: :lower))) == plain(json(text))

    # Only `host error` has the older form.
    short = String.replace(hex, "0c0604", "0c0603", global: false)
    assert_raise HostError, fn -> Binary.decode(Base.decode16!(short, case: :lower)) end
  end

  # An op-result frame whose result is the item between prefix and suffix.
  @op_result_prefix "4e5442010106060703011201671206726573756c74"
  @op_result_suffix "000000"

  test "a Path result round-trips as tag 0x14 with its steps" do
    frame = %{"m" => "op-result", "ref" => 1, "group" => "g", "result" => %{"$path" => ["a", 2, -1]}}
    bytes = Base.decode16!(@op_result_prefix <> "140305016103021001" <> @op_result_suffix, case: :lower)
    assert Binary.encode(frame) == bytes
    assert plain(Binary.decode(bytes)) == frame
  end

  test "a Path refuses a zero, out-of-range or non-step item" do
    # 0, 2147483648, -2147483648 and an empty List
    for step <- ["0300", "038080808008", "108080808008", "0600"] do
      bytes = Base.decode16!(@op_result_prefix <> "1401" <> step <> @op_result_suffix, case: :lower)
      assert_raise HostError, fn -> Binary.decode(bytes) end
    end
  end

  test "callback results use the specified tags and preserve Nothing and failure Data" do
    for {tag, m, result} <- [
          {6, "op-result", %{"result" => nil}},
          {6, "op-result", %{"started" => true}},
          {6, "op-result", %{"done" => true}},
          {6, "op-result", %{"limit" => true}},
          {6, "op-result", %{"hostError" => ""}},
          {7, "prop-result", %{"value" => nil}},
          {7, "prop-result", %{"ok" => true}},
          {7, "prop-result",
           %{"fail" => %{"code" => "bad", "message" => "no", "data" => [nil, %{"$bytes" => "AAE="}]}}},
          {8, "effect-result", %{"status" => "failed"}},
          {9, "release-result", %{}}
        ] do
      frame = Map.merge(%{"m" => m, "ref" => 1, "group" => "g"}, result)
      assert <<"NTB", 1, 1, ^tag, _::binary>> = bytes = Binary.encode(frame)
      assert plain(Binary.decode(bytes)) == frame
    end

    # Independent literal vector: ref=1, group=g, outcome=result, Nothing,
    # absent code/message, charged=0.
    assert Binary.encode(%{"m" => "op-result", "ref" => 1, "group" => "g", "result" => nil, "charged" => 0}) ==
             <<"NTB", 1, 1, 6, 6, 7, 3, 1, 0x12, 1, "g", 0x12, 6, "result", 0, 0, 0, 3, 0>>
  end

  test "callback needs keep notices outside the need and distinguish a Nothing setter" do
    for need <- [
          %{"m" => "op", "args" => [nil, %{"$function" => ["s", "f", "h"]}], "automatic" => false},
          %{"m" => "prop", "object" => %{"$object" => ["box", "one"]}, "prop" => "value"},
          %{"m" => "prop", "object" => %{"$object" => ["box", "one"]}, "prop" => "value", "value" => nil},
          %{"m" => "prop", "object" => %{"$object" => ["box", "one"]}, "op" => "at", "selector" => 2},
          %{"m" => "effect", "grants" => ["a", "b"], "phase" => "begin"},
          %{"m" => "release", "reason" => "stop", "now" => "2026-10-19T12:00:00Z"}
        ] do
      frame = %{"ref" => 1, "need" => need, "abandoned" => ["c1"], "settled" => ["c2"], "trace" => ["line"]}
      bytes = Binary.encode(frame)
      decoded = plain(Binary.decode(bytes))
      assert decoded == frame
      assert_raise HostError, fn -> Binary.decode(bytes <> <<0>>) end
      assert_raise HostError, fn -> Binary.decode(binary_part(bytes, 0, byte_size(bytes) - 1)) end
    end
  end

  test "every specialized Report keeps its kind" do
    kinds = [
      "run end",
      "run started",
      "run discarded",
      "run accounting",
      "causal work",
      "stop",
      "unhandled",
      "call failed",
      "effect failure",
      "decided",
      "host error",
      "charge result"
    ]

    frame = %{
      "ref" => 1,
      "delivery" => "d1",
      "token" => 1,
      "ok" => %{"state" => "idle", "fuelUsed" => 0, "reports" => Enum.map(kinds, &%{"kind" => &1})}
    }

    assert %{"ok" => %{"reports" => reports}} = plain(Binary.decode(Binary.encode(frame)))
    assert Enum.map(reports, & &1["kind"]) == kinds
  end

  test "a field's message, not its key name, decides where nested Values sit" do
    reports = [
      %{"kind" => "run end", "result" => "r", "error" => %{"code" => "e"}},
      %{"kind" => "unhandled", "message" => %{"name" => "n", "args" => ["a"]}, "target" => "t"},
      %{"kind" => "decided", "vetoes" => [%{"reason" => "v", "script" => "s"}]},
      # Keys that hold Values elsewhere stay protocol data here.
      %{"kind" => "call failed", "operation" => %{"result" => "p", "fn" => "q"}}
    ]

    frame = %{
      "ref" => 1,
      "delivery" => "d1",
      "token" => 1,
      "ok" => %{"state" => "idle", "fuelUsed" => 0, "reports" => reports}
    }

    bytes = Binary.encode(frame)
    assert plain(Binary.decode(bytes)) == frame

    for value <- ~w(r e a t v), do: assert(bytes =~ <<5, 1, value::binary>>)
    for text <- ~w(n s p q), do: assert(bytes =~ <<0x12, 1, text::binary>>)
  end

  test "deep Values have no fixed nesting limit" do
    deep = Enum.reduce(1..20_000, 0, fn _, v -> [v] end)
    frame = %{"m" => "call-pump", "ref" => 1, "group" => "g", "token" => 1, "fn" => nil, "args" => [deep]}
    assert %{"args" => [^deep]} = plain(Binary.decode(Binary.encode(frame)))
  end

  test "malformed frames are refused" do
    good = Binary.encode(%{"ref" => 1, "err" => %{"kind" => "host error", "code" => "x", "detail" => "y"}})
    <<prefix::binary-size(5), _tag, rest::binary>> = good

    for bad <- [
          <<>>,
          "{}",
          good <> <<0>>,
          binary_part(good, 0, byte_size(good) - 1),
          <<prefix::binary, 0x7F, rest::binary>>,
          <<"NTB", 2, 1, 0x81, rest::binary>>,
          <<"NTB", 1, 0, 0x81, rest::binary>>,
          # A list one field short.
          <<prefix::binary, 0x81, 6, 5, binary_part(rest, 2, byte_size(rest) - 3)::binary>>,
          # The ref as an overlong LEB128.
          <<prefix::binary, 0x81, 6, 6, 3, 0x81, 0x00, binary_part(rest, 4, byte_size(rest) - 4)::binary>>
        ] do
      assert_raise HostError, fn -> Binary.decode(bad) end
    end
  end

  test "non-canonical Values are refused" do
    frame = fn arg ->
      <<"NTB", 1, 1, 0x05, 6, 9, 3, 1, 0x12, 1, "g", 3, 1, 0, 6, 1>> <> arg <> <<0, 0, 0, 0>>
    end

    assert %{"args" => [1]} = plain(Binary.decode(frame.(<<3, 1>>)))

    for bad <- [
          # A decimal item for a number an integer item holds.
          <<4, 1, "1">>,
          # Negative zero.
          <<0x10, 0>>,
          # Text not in NFC.
          <<5, 3, "e", 0xCC, 0x81>>,
          # Protocol text in a Value.
          <<0x12, 1, "x">>,
          # A repeated Map key.
          <<7, 2, 5, 1, "a", 0, 5, 1, "a", 0>>,
          # Function metadata, not negotiated.
          <<0x13, 6, 5, 0, 5, 0, 5, 0, 0, 3, 0, 3, 0>>,
          # A Core-error Map, not negotiated.
          <<0x11, 0>>
        ] do
      assert_raise HostError, fn -> Binary.decode(frame.(bad)) end
    end
  end

  test "a binary frame is told apart before any JSON reading" do
    assert Binary.binary?(<<"NTB", 1, 1>>)
    refute Binary.binary?(~s({"m":"hello"}))
  end
end
